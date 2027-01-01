//! How a project lives inside its Loro document.
//!
//! One Loro document holds a whole project. Its `files` map is keyed by a
//! random file id; each entry is a map with a `path` and either a `text`
//! container (a source file) or a `hash` (an asset whose bytes are on disk).
//! Random ids mean two people who create a file at once get two entries,
//! never one entry that silently drops the other's text.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use loro::cursor::{Cursor, Side};
use loro::{
    ContainerTrait as _, ExportMode, Frontiers, LoroDoc, LoroMap, LoroText, LoroValue, TextDelta,
    ValueOrContainer, VersionVector,
};

use crate::api::{CheckpointFileDiff, CheckpointFileStatus, FileEntry, View};
use crate::limits::PATH_MAX;
use crate::review::Refused;

pub const FILES: &str = "files";
pub const REFERENCES: &str = "references";
pub const SETTINGS: &str = "settings";
pub const THREADS: &str = "threads";

/// Counts open comment threads and distinct pending suggestion IDs (`ins`/`del` marks)
/// in the project document.
#[must_use]
pub fn review_counts(doc: &LoroDoc) -> (u32, u32) {
    let mut open_comments = 0u32;
    doc.get_map(THREADS).for_each(|_, val| {
        if let ValueOrContainer::Container(loro::Container::Map(thread)) = val {
            let resolved = matches!(
                thread.get("resolved"),
                Some(ValueOrContainer::Value(LoroValue::Bool(true)))
            );
            if !resolved {
                open_comments = open_comments.saturating_add(1);
            }
        }
    });

    let mut suggestion_ids = BTreeSet::new();
    doc.get_map(FILES).for_each(|_, val| {
        let ValueOrContainer::Container(loro::Container::Map(entry)) = val else {
            return;
        };
        let Some(ValueOrContainer::Container(loro::Container::Text(text))) = entry.get("text")
        else {
            return;
        };
        for delta in text.to_delta() {
            if let TextDelta::Insert {
                attributes: Some(attrs),
                ..
            } = delta
            {
                for key in [INSERTED, DELETED] {
                    if let Some(LoroValue::String(raw)) = attrs.get(key)
                        && let Ok(parsed) = serde_json::from_str::<serde_json::Value>(raw)
                        && let Some(id) = parsed.get("id").and_then(serde_json::Value::as_str)
                        && !id.is_empty()
                    {
                        suggestion_ids.insert(id.to_owned());
                    }
                }
            }
        }
    });
    (
        open_comments,
        u32::try_from(suggestion_ids.len()).unwrap_or(u32::MAX),
    )
}

/// Extracts comment threads and tracked suggestions from `doc` in UTF-16
/// coordinates mapped through `projections` (matching `web/src/workspace/export.ts`)
/// for annotated / rendered review PDF export.
#[must_use]
#[expect(
    clippy::too_many_lines,
    reason = "extracts comments and suggestions together"
)]
pub fn pdf_review_data<S: std::hash::BuildHasher, P: std::hash::BuildHasher>(
    doc: &LoroDoc,
    names: &HashMap<String, String, S>,
    projections: &HashMap<String, ProjectedText, P>,
) -> (
    Vec<nisaba_compile_core::PdfComment>,
    Vec<nisaba_compile_core::PdfSuggestion>,
) {
    let project_range = |path: &str, start: usize, end: usize| -> (usize, usize) {
        if let Some(proj) = projections.get(path) {
            (
                proj.to_projected_offset(start),
                proj.to_projected_offset(end),
            )
        } else {
            (start, end)
        }
    };
    let mut files_by_id: HashMap<String, (String, String, LoroText)> = HashMap::new();
    let mut suggestions = Vec::new();

    doc.get_map(FILES).for_each(|id, val| {
        let ValueOrContainer::Container(loro::Container::Map(entry)) = val else {
            return;
        };
        let Some(ValueOrContainer::Value(LoroValue::String(path))) = entry.get("path") else {
            return;
        };
        let Some(ValueOrContainer::Container(loro::Container::Text(text))) = entry.get("text")
        else {
            return;
        };
        let path_str = path.to_string();
        let mut utf16_pos = 0usize;
        for delta in text.to_delta() {
            if let TextDelta::Insert { insert, attributes } = delta {
                let len_u16 = insert.encode_utf16().count();
                if let Some(attrs) = attributes {
                    for key in [INSERTED, DELETED] {
                        if let Some(LoroValue::String(raw)) = attrs.get(key)
                            && let Ok(parsed) = serde_json::from_str::<serde_json::Value>(raw)
                        {
                            let sid = parsed
                                .get("id")
                                .and_then(serde_json::Value::as_str)
                                .unwrap_or("")
                                .to_owned();
                            let author_id = parsed
                                .get("author")
                                .and_then(serde_json::Value::as_str)
                                .unwrap_or("");
                            let author = names
                                .get(author_id)
                                .cloned()
                                .unwrap_or_else(|| author_id.to_owned());
                            let (start_utf16, end_utf16) =
                                project_range(&path_str, utf16_pos, utf16_pos + len_u16);
                            suggestions.push(nisaba_compile_core::PdfSuggestion {
                                id: sid,
                                kind: key.to_owned(),
                                path: path_str.clone(),
                                start_utf16,
                                end_utf16,
                                author,
                                text: insert.clone(),
                            });
                        }
                    }
                }
                utf16_pos += len_u16;
            }
        }
        files_by_id.insert(id.to_owned(), (path_str, text.to_string(), text));
    });

    let mut comments = Vec::new();
    doc.get_map(THREADS).for_each(|tid, val| {
        let ValueOrContainer::Container(loro::Container::Map(thread)) = val else {
            return;
        };
        let Some(ValueOrContainer::Value(LoroValue::String(file_id))) = thread.get("file") else {
            return;
        };
        let Some((path, text_str, _)) = files_by_id.get(file_id.as_str()) else {
            return;
        };
        let quote = match thread.get("quote") {
            Some(ValueOrContainer::Value(LoroValue::String(q))) => q.to_string(),
            _ => String::new(),
        };
        let resolved = matches!(
            thread.get("resolved"),
            Some(ValueOrContainer::Value(LoroValue::Bool(true)))
        );
        let pos_u16 = |key: &str| -> usize {
            let Some(bytes) = map_binary(&thread, key) else {
                return 0;
            };
            let Ok(cursor) = Cursor::decode(&bytes) else {
                return 0;
            };
            let Ok(res) = doc.get_cursor_pos(&cursor) else {
                return 0;
            };
            text_str
                .chars()
                .take(res.current.pos)
                .map(char::len_utf16)
                .sum()
        };
        let s = pos_u16("start");
        let e = pos_u16("end");
        let (orig_s, orig_e) = if s <= e { (s, e) } else { (e, s) };
        let (start_utf16, end_utf16) = project_range(path, orig_s, orig_e);

        let mut messages = Vec::new();
        let mut first_author = String::new();
        if let Some(ValueOrContainer::Container(loro::Container::List(list))) =
            thread.get("messages")
        {
            for i in 0..list.len() {
                if let Some(ValueOrContainer::Container(loro::Container::Map(m))) = list.get(i) {
                    let author_id = match m.get("author") {
                        Some(ValueOrContainer::Value(LoroValue::String(a))) => a.to_string(),
                        _ => String::new(),
                    };
                    let author = names.get(&author_id).cloned().unwrap_or(author_id);
                    if i == 0 {
                        first_author.clone_from(&author);
                    }
                    let body = match m.get("body") {
                        Some(ValueOrContainer::Value(LoroValue::String(b))) => b.to_string(),
                        _ => String::new(),
                    };
                    let time_ms = match m.get("time") {
                        Some(ValueOrContainer::Value(LoroValue::I64(t))) => t,
                        #[expect(
                            clippy::cast_possible_truncation,
                            reason = "JS ms timestamps fit in i64"
                        )]
                        Some(ValueOrContainer::Value(LoroValue::Double(t))) => t as i64,
                        _ => 0,
                    };
                    let time_iso = time::OffsetDateTime::from_unix_timestamp(time_ms / 1000)
                        .map_or_else(
                            |_| String::new(),
                            |dt| {
                                format!(
                                    "{:04}-{:02}-{:02}",
                                    dt.year(),
                                    u8::from(dt.month()),
                                    dt.day()
                                )
                            },
                        );
                    messages.push(nisaba_compile_core::PdfCommentMessage {
                        author,
                        time_iso,
                        body,
                    });
                }
            }
        }
        comments.push(nisaba_compile_core::PdfComment {
            id: tid.to_owned(),
            path: path.clone(),
            start_utf16,
            end_utf16,
            quote,
            author: first_author,
            resolved,
            messages,
        });
    });

    (comments, suggestions)
}

/// A file to add to a project.
pub enum NewFile {
    Text { path: String, text: String },
    Asset { path: String, hash: String },
}

/// Reads every file from the document, sorted by path.
#[must_use]
pub fn files(doc: &LoroDoc) -> Vec<FileEntry> {
    files_in_view(doc, View::Written)
}

/// Reads every file from the document with its text in `view`: as written,
/// with suggestions applied, or as it was before them (DESIGN.md section 5).
#[must_use]
pub fn files_in_view(doc: &LoroDoc, view: View) -> Vec<FileEntry> {
    let mut out = Vec::new();
    doc.get_map(FILES).for_each(|id, value| {
        let ValueOrContainer::Container(loro::Container::Map(entry)) = value else {
            return;
        };
        let path = match entry.get("path") {
            Some(ValueOrContainer::Value(LoroValue::String(p))) => p.to_string(),
            _ => return,
        };
        let text = match entry.get("text") {
            Some(ValueOrContainer::Container(loro::Container::Text(t))) => {
                Some(text_in_view(&t, view))
            }
            _ => None,
        };
        let hash = match entry.get("hash") {
            Some(ValueOrContainer::Value(LoroValue::String(h))) => Some(h.to_string()),
            _ => None,
        };
        out.push(FileEntry {
            id: id.to_string(),
            path,
            text,
            hash,
        });
    });
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out
}

/// Runs `change` on a copy of the document in `snapshot` and gives the Loro
/// update it amounts to, empty when it changed nothing. The update is what the
/// server feeds through the room, exactly like an update from a browser.
pub fn change<T>(
    snapshot: &[u8],
    change: impl FnOnce(&LoroDoc) -> Result<T, Refused>,
) -> Result<(Vec<u8>, T), Refused> {
    let doc = LoroDoc::new();
    nisaba_sync::configure_text_styles(&doc);
    doc.import(snapshot)?;
    doc.set_peer_id(rand::random::<u64>() | 1)?;
    let before: VersionVector = doc.oplog_vv();
    let made = change(&doc)?;
    doc.commit();
    if doc.oplog_vv() == before {
        return Ok((Vec::new(), made));
    }
    let update = doc
        .export(ExportMode::updates(&before))
        .map_err(|e| Refused(e.to_string()))?;
    Ok((update, made))
}

/// Builds a Loro update that adds `new` files on top of the document state in
/// `snapshot` (empty for a new project). The update is what the server feeds
/// through the room, exactly like an update from a browser.
pub fn add_files(snapshot: Option<&[u8]>, new: Vec<NewFile>) -> Result<Vec<u8>, String> {
    let doc = LoroDoc::new();
    nisaba_sync::configure_text_styles(&doc);
    if let Some(bytes) = snapshot {
        doc.import(bytes).map_err(|e| e.to_string())?;
    }
    doc.set_peer_id(rand::random::<u64>() | 1)
        .map_err(|e| e.to_string())?;
    let before: VersionVector = doc.oplog_vv();
    let files = doc.get_map(FILES);
    for file in new {
        let id = format!("{:016x}", rand::random::<u64>());
        let entry = files
            .insert_container(&id, LoroMap::new())
            .map_err(|e| e.to_string())?;
        match file {
            NewFile::Text { path, text } => {
                entry.insert("path", path).map_err(|e| e.to_string())?;
                let body = entry
                    .insert_container("text", LoroText::new())
                    .map_err(|e| e.to_string())?;
                body.insert(0, &text).map_err(|e| e.to_string())?;
            }
            NewFile::Asset { path, hash } => {
                entry.insert("path", path).map_err(|e| e.to_string())?;
                entry.insert("hash", hash).map_err(|e| e.to_string())?;
            }
        }
    }
    doc.commit();
    doc.export(ExportMode::updates(&before))
        .map_err(|e| e.to_string())
}

/// The mark of a suggested insertion.
pub const INSERTED: &str = nisaba_sync::INSERTED;
/// The mark of a suggested deletion.
pub const DELETED: &str = nisaba_sync::DELETED;

/// One kept run of text from a view projection, mapping projected UTF-16
/// offsets back to original UTF-16 offsets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectedSegment {
    pub projected_start: usize,
    pub original_start: usize,
    pub len_utf16: usize,
}

/// Text projected into a review view along with its UTF-16 offset map.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectedText {
    pub text: String,
    pub original_len_utf16: usize,
    pub segments: Vec<ProjectedSegment>,
}

impl ProjectedText {
    /// Maps a UTF-16 offset in the projected text back to its UTF-16 offset in
    /// the original editor text.
    #[must_use]
    pub fn to_original_offset(&self, projected_offset: usize, is_end: bool) -> usize {
        if self.segments.is_empty() {
            return 0;
        }
        for seg in &self.segments {
            let seg_end = seg.projected_start + seg.len_utf16;
            if projected_offset < seg_end {
                return seg.original_start + projected_offset.saturating_sub(seg.projected_start);
            }
            if is_end && projected_offset == seg_end {
                return seg.original_start + seg.len_utf16;
            }
        }
        let last = self.segments.last().expect("non-empty segments");
        last.original_start + last.len_utf16
    }

    /// Maps a UTF-16 range `[start, end]` in projected text back to original UTF-16 offsets.
    #[must_use]
    pub fn to_original_range(&self, start: usize, end: usize) -> (usize, usize) {
        let orig_start = self.to_original_offset(start, false);
        let orig_end = if end <= start {
            orig_start
        } else {
            self.to_original_offset(end, true).max(orig_start)
        };
        (orig_start, orig_end)
    }

    /// Maps a UTF-16 offset in original editor text forward to its UTF-16 offset
    /// in the projected text (matching `web/src/sync/review.ts`).
    #[must_use]
    pub fn to_projected_offset(&self, original_offset: usize) -> usize {
        if self.segments.is_empty() {
            return 0;
        }
        for seg in &self.segments {
            if original_offset < seg.original_start {
                return seg.projected_start;
            }
            let seg_end = seg.original_start + seg.len_utf16;
            if original_offset <= seg_end {
                return seg.projected_start + (original_offset - seg.original_start);
            }
        }
        let last = self.segments.last().expect("non-empty segments");
        last.projected_start + last.len_utf16
    }
}

/// Projects one text into `view`, returning both the projected string and its
/// UTF-16 offset map back to the original document text.
#[must_use]
pub fn project_text_in_view(text: &LoroText, view: View) -> ProjectedText {
    if view == View::Written {
        let s = text.to_string();
        let len_utf16 = s.encode_utf16().count();
        let segments = if len_utf16 > 0 {
            vec![ProjectedSegment {
                projected_start: 0,
                original_start: 0,
                len_utf16,
            }]
        } else {
            Vec::new()
        };
        return ProjectedText {
            text: s,
            original_len_utf16: len_utf16,
            segments,
        };
    }
    let drop = match view {
        View::Written => unreachable!(),
        View::Applied => DELETED,
        View::Original => INSERTED,
    };
    let mut out = String::new();
    let mut segments: Vec<ProjectedSegment> = Vec::new();
    let mut orig_pos = 0usize;
    let mut proj_pos = 0usize;
    for delta in text.to_delta() {
        if let TextDelta::Insert { insert, attributes } = delta {
            let len_utf16 = insert.encode_utf16().count();
            let marked = attributes
                .as_ref()
                .and_then(|a| a.get(drop))
                .is_some_and(|v| !matches!(v, LoroValue::Null));
            if !marked && len_utf16 > 0 {
                out.push_str(&insert);
                if let Some(last) = segments.last_mut()
                    && last.original_start + last.len_utf16 == orig_pos
                    && last.projected_start + last.len_utf16 == proj_pos
                {
                    last.len_utf16 += len_utf16;
                } else {
                    segments.push(ProjectedSegment {
                        projected_start: proj_pos,
                        original_start: orig_pos,
                        len_utf16,
                    });
                }
                proj_pos += len_utf16;
            }
            orig_pos += len_utf16;
        }
    }
    ProjectedText {
        text: out,
        original_len_utf16: orig_pos,
        segments,
    }
}

/// Reads every file from the document in `view`, plus the UTF-16 offset maps
/// for text files so compile diagnostics can be mapped back to original offsets.
#[must_use]
pub fn files_in_view_projected(
    doc: &LoroDoc,
    view: View,
) -> (
    Vec<FileEntry>,
    std::collections::HashMap<String, ProjectedText>,
) {
    let mut out = Vec::new();
    let mut projections = std::collections::HashMap::new();
    doc.get_map(FILES).for_each(|id, value| {
        let ValueOrContainer::Container(loro::Container::Map(entry)) = value else {
            return;
        };
        let path = match entry.get("path") {
            Some(ValueOrContainer::Value(LoroValue::String(p))) => p.to_string(),
            _ => return,
        };
        let text = match entry.get("text") {
            Some(ValueOrContainer::Container(loro::Container::Text(t))) => {
                let projected = project_text_in_view(&t, view);
                let s = projected.text.clone();
                projections.entry(path.clone()).or_insert(projected);
                Some(s)
            }
            _ => None,
        };
        let hash = match entry.get("hash") {
            Some(ValueOrContainer::Value(LoroValue::String(h))) => Some(h.to_string()),
            _ => None,
        };
        out.push(FileEntry {
            id: id.to_string(),
            path,
            text,
            hash,
        });
    });
    out.sort_by(|a, b| a.path.cmp(&b.path));
    (out, projections)
}

/// One text in one view. "As written" is the text as it is. "With
/// suggestions applied" drops text marked `del`. "Original" drops text
/// marked `ins`. The client has the same function, and the fixture
/// `tests/fixtures/views.json` keeps the two equal.
#[must_use]
pub fn text_in_view(text: &LoroText, view: View) -> String {
    project_text_in_view(text, view).text
}

/// Forks `current` (or `stored_snapshot` when the checkpoint predates an
/// archive import) at `frontiers_bytes` and computes both the files at that
/// checkpoint and a per-file diff against `current`.
pub fn diff_checkpoint(
    current: &LoroDoc,
    frontiers_bytes: &[u8],
    stored_snapshot: Option<&[u8]>,
) -> Result<(Vec<FileEntry>, Vec<CheckpointFileDiff>), String> {
    let frontiers = Frontiers::decode(frontiers_bytes).map_err(|e| e.to_string())?;
    let forked = if let Some(bytes) = stored_snapshot {
        let base = LoroDoc::new();
        nisaba_sync::configure_text_styles(&base);
        base.import(bytes).map_err(|e| e.to_string())?;
        base.fork_at(&frontiers).map_err(|e| e.to_string())?
    } else {
        current.fork_at(&frontiers).map_err(|e| e.to_string())?
    };
    nisaba_sync::configure_text_styles(&forked);
    let cp_files = files(&forked);
    let cur_files = files(current);

    let mut cp_by_path: BTreeMap<String, &FileEntry> = BTreeMap::new();
    for f in &cp_files {
        cp_by_path.insert(f.path.clone(), f);
    }
    let mut cur_by_path: BTreeMap<String, &FileEntry> = BTreeMap::new();
    for f in &cur_files {
        cur_by_path.insert(f.path.clone(), f);
    }

    let paths: BTreeSet<String> = cp_by_path
        .keys()
        .chain(cur_by_path.keys())
        .cloned()
        .collect();

    let mut diffs = Vec::with_capacity(paths.len());
    for path in paths {
        let cp = cp_by_path.get(&path).copied();
        let cur = cur_by_path.get(&path).copied();
        let status = match (cp, cur) {
            (Some(a), Some(b)) => {
                if a.text == b.text && a.hash == b.hash {
                    CheckpointFileStatus::Unchanged
                } else {
                    CheckpointFileStatus::Modified
                }
            }
            (Some(_), None) => CheckpointFileStatus::Removed,
            (None, Some(_)) => CheckpointFileStatus::Added,
            (None, None) => continue,
        };
        diffs.push(CheckpointFileDiff {
            path,
            status,
            checkpoint_text: cp.and_then(|f| f.text.clone()),
            current_text: cur.and_then(|f| f.text.clone()),
            checkpoint_hash: cp.and_then(|f| f.hash.clone()),
            current_hash: cur.and_then(|f| f.hash.clone()),
        });
    }

    Ok((cp_files, diffs))
}

/// Why building a restore update failed.
#[derive(Debug)]
pub enum RestoreError {
    MissingAsset(String),
    Internal(String),
}

struct TargetFile {
    path: String,
    text: Option<String>,
    marks: Vec<(std::ops::Range<usize>, String, LoroValue)>,
    hash: Option<String>,
}

fn extract_marks(text: &LoroText) -> Vec<(std::ops::Range<usize>, String, LoroValue)> {
    let mut marks = Vec::new();
    let mut pos = 0usize;
    for delta in text.to_delta() {
        if let TextDelta::Insert { insert, attributes } = delta {
            let len = insert.chars().count();
            if len > 0
                && let Some(attrs) = attributes
            {
                for key in [INSERTED, DELETED] {
                    if let Some(val) = attrs.get(key)
                        && !matches!(val, LoroValue::Null)
                    {
                        marks.push((pos..pos + len, key.to_owned(), val.clone()));
                    }
                }
            }
            pos += len;
        }
    }
    marks
}

fn sync_text_marks(
    cur: &LoroText,
    target_marks: &[(std::ops::Range<usize>, String, LoroValue)],
) -> Result<(), String> {
    let len = cur.len_unicode();
    if len > 0 {
        let existing = extract_marks(cur);
        if !existing.is_empty() {
            cur.unmark(0..len, INSERTED).map_err(|e| e.to_string())?;
            cur.unmark(0..len, DELETED).map_err(|e| e.to_string())?;
        }
    }
    for (range, key, val) in target_marks {
        if range.start < range.end && range.end <= len {
            cur.mark(range.clone(), key, val.clone())
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn collect_target_files(target: &LoroDoc) -> HashMap<String, TargetFile> {
    let mut target_files: HashMap<String, TargetFile> = HashMap::new();
    target.get_map(FILES).for_each(|id, value| {
        let ValueOrContainer::Container(loro::Container::Map(entry)) = value else {
            return;
        };
        let Some(ValueOrContainer::Value(LoroValue::String(path))) = entry.get("path") else {
            return;
        };
        let (text, marks) = match entry.get("text") {
            Some(ValueOrContainer::Container(loro::Container::Text(t))) => {
                (Some(t.to_string()), extract_marks(&t))
            }
            _ => (None, Vec::new()),
        };
        let hash = match entry.get("hash") {
            Some(ValueOrContainer::Value(LoroValue::String(h))) => Some(h.to_string()),
            _ => None,
        };
        target_files.insert(
            id.to_owned(),
            TargetFile {
                path: path.to_string(),
                text,
                marks,
                hash,
            },
        );
    });
    target_files
}

/// Builds ONE Loro update that transforms the document in `snapshot` into the
/// state at `frontiers_bytes` (optionally forked from `target_snapshot` when
/// restoring a pre-import checkpoint) without rewinding history.
pub fn build_restore_update(
    snapshot: &[u8],
    frontiers_bytes: &[u8],
    target_snapshot: Option<&[u8]>,
    asset_exists: impl Fn(&str) -> Result<bool, String>,
) -> Result<Vec<u8>, RestoreError> {
    let doc = LoroDoc::new();
    nisaba_sync::configure_text_styles(&doc);
    doc.import(snapshot)
        .map_err(|e| RestoreError::Internal(e.to_string()))?;
    doc.set_peer_id(rand::random::<u64>() | 1)
        .map_err(|e| RestoreError::Internal(e.to_string()))?;

    let frontiers =
        Frontiers::decode(frontiers_bytes).map_err(|e| RestoreError::Internal(e.to_string()))?;
    let target = if let Some(bytes) = target_snapshot {
        let base = LoroDoc::new();
        nisaba_sync::configure_text_styles(&base);
        base.import(bytes)
            .map_err(|e| RestoreError::Internal(e.to_string()))?;
        base.fork_at(&frontiers)
            .map_err(|e| RestoreError::Internal(e.to_string()))?
    } else {
        doc.fork_at(&frontiers)
            .map_err(|e| RestoreError::Internal(e.to_string()))?
    };
    nisaba_sync::configure_text_styles(&target);

    // Collect target files and verify referenced assets exist in project_assets.
    let target_files = collect_target_files(&target);

    for tf in target_files.values() {
        if let Some(ref hash) = tf.hash {
            let exists = asset_exists(hash).map_err(RestoreError::Internal)?;
            if !exists {
                return Err(RestoreError::MissingAsset(hash.clone()));
            }
        }
    }

    let before: VersionVector = doc.oplog_vv();
    let replaced_text_files =
        reconcile_files(&doc, target_files).map_err(RestoreError::Internal)?;

    if !replaced_text_files.is_empty() {
        doc.commit();
        reanchor_threads(&doc, &target, &replaced_text_files).map_err(RestoreError::Internal)?;
    }

    // Reconcile `references` map (flat key -> LoroValue).
    reconcile_flat_map(&doc.get_map(REFERENCES), &target.get_map(REFERENCES))
        .map_err(RestoreError::Internal)?;
    // Reconcile `settings` map (flat key -> LoroValue).
    reconcile_flat_map(&doc.get_map(SETTINGS), &target.get_map(SETTINGS))
        .map_err(RestoreError::Internal)?;

    doc.commit();
    if doc.oplog_vv() == before {
        return Ok(Vec::new());
    }
    doc.export(ExportMode::updates(&before))
        .map_err(|e| RestoreError::Internal(e.to_string()))
}

fn reconcile_files(
    doc: &LoroDoc,
    target_files: HashMap<String, TargetFile>,
) -> Result<HashMap<String, LoroText>, String> {
    let files_map = doc.get_map(FILES);
    let mut current_ids = Vec::new();
    files_map.for_each(|id, _| current_ids.push(id.to_owned()));
    for id in current_ids {
        if !target_files.contains_key(&id) {
            files_map.delete(&id).map_err(|e| e.to_string())?;
        }
    }

    let mut replaced_text_files: HashMap<String, LoroText> = HashMap::new();
    for (id, tf) in target_files {
        let existing_entry = match files_map.get(&id) {
            Some(ValueOrContainer::Container(loro::Container::Map(m))) => Some(m),
            _ => None,
        };
        let entry = match existing_entry {
            Some(m) => m,
            None => files_map
                .insert_container(&id, LoroMap::new())
                .map_err(|e| e.to_string())?,
        };
        let cur_path = match entry.get("path") {
            Some(ValueOrContainer::Value(LoroValue::String(p))) => Some(p.to_string()),
            _ => None,
        };
        if cur_path.as_deref() != Some(tf.path.as_str()) {
            entry
                .insert("path", tf.path.as_str())
                .map_err(|e| e.to_string())?;
        }
        if let Some(target_text) = tf.text {
            if entry.get("hash").is_some() {
                entry.delete("hash").map_err(|e| e.to_string())?;
            }
            let (text_container, replaced) = match entry.get("text") {
                Some(ValueOrContainer::Container(loro::Container::Text(t))) => (t, false),
                _ => (
                    entry
                        .insert_container("text", LoroText::new())
                        .map_err(|e| e.to_string())?,
                    true,
                ),
            };
            if text_container.to_string() != target_text {
                update_text_by_words(&text_container, &target_text)?;
            }
            sync_text_marks(&text_container, &tf.marks)?;
            if replaced {
                replaced_text_files.insert(id, text_container);
            }
        } else if let Some(target_hash) = tf.hash {
            if entry.get("text").is_some() {
                entry.delete("text").map_err(|e| e.to_string())?;
            }
            let cur_hash = match entry.get("hash") {
                Some(ValueOrContainer::Value(LoroValue::String(h))) => Some(h.to_string()),
                _ => None,
            };
            if cur_hash.as_deref() != Some(target_hash.as_str()) {
                entry
                    .insert("hash", target_hash.as_str())
                    .map_err(|e| e.to_string())?;
            }
        }
    }
    Ok(replaced_text_files)
}

/// Re-anchors comment threads whose file received a new `LoroText` container
/// during restore (e.g. a file that was deleted after the checkpoint and
/// recreated by restore). Threads whose cursors resolve on the target
/// checkpoint's `LoroText` container are re-anchored at those exact Unicode
/// offsets on the new container; threads created after the checkpoint whose
/// anchor cannot be resolved on the target text collapse to offset 0 on the new
/// container so they appear under "Text removed" instead of pointing at a dead
/// container.
fn map_binary(map: &LoroMap, key: &str) -> Option<Vec<u8>> {
    match map.get(key) {
        Some(ValueOrContainer::Value(LoroValue::Binary(b))) => Some(b.to_vec()),
        _ => None,
    }
}

fn resolve_cursor_pair(
    target: &LoroDoc,
    target_text: &LoroText,
    thread: &LoroMap,
    max_len: usize,
) -> Option<(usize, usize)> {
    let start_c = Cursor::decode(&map_binary(thread, "start")?).ok()?;
    let end_c = Cursor::decode(&map_binary(thread, "end")?).ok()?;
    if start_c.container != target_text.id() || end_c.container != target_text.id() {
        return None;
    }
    let s = target
        .get_cursor_pos(&start_c)
        .ok()?
        .current
        .pos
        .min(max_len);
    let e = target.get_cursor_pos(&end_c).ok()?.current.pos.min(max_len);
    Some(if s <= e { (s, e) } else { (e, s) })
}

fn reanchor_threads(
    doc: &LoroDoc,
    target: &LoroDoc,
    replaced_text_files: &HashMap<String, LoroText>,
) -> Result<(), String> {
    let threads_map = doc.get_map(THREADS);
    let target_threads = target.get_map(THREADS);
    let target_files = target.get_map(FILES);

    let mut to_reanchor: Vec<(String, String, LoroMap)> = Vec::new();
    threads_map.for_each(|tid, val| {
        let ValueOrContainer::Container(loro::Container::Map(thread)) = val else {
            return;
        };
        let Some(ValueOrContainer::Value(LoroValue::String(file_id))) = thread.get("file") else {
            return;
        };
        if replaced_text_files.contains_key(file_id.as_str()) {
            to_reanchor.push((tid.to_owned(), file_id.to_string(), thread));
        }
    });

    for (tid, file_id, thread) in to_reanchor {
        let new_text = &replaced_text_files[&file_id];
        let target_text = match target_files.get(&file_id) {
            Some(ValueOrContainer::Container(loro::Container::Map(entry))) => {
                match entry.get("text") {
                    Some(ValueOrContainer::Container(loro::Container::Text(t))) => Some(t),
                    _ => None,
                }
            }
            _ => None,
        };
        let quote = match thread.get("quote") {
            Some(ValueOrContainer::Value(LoroValue::String(q))) => Some(q.to_string()),
            _ => None,
        };
        let target_thread = match target_threads.get(&tid) {
            Some(ValueOrContainer::Container(loro::Container::Map(m))) => Some(m),
            _ => None,
        };
        let max_len = new_text.len_unicode();
        let resolved = target_text.as_ref().and_then(|tt| {
            let (start_pos, end_pos) =
                resolve_cursor_pair(target, tt, &thread, max_len).or_else(|| {
                    // On repeated delete -> restore cycles, the current thread's cursors point to
                    // the prior replacement container rather than the target checkpoint's container;
                    // fall back to the target thread's saved cursors when available.
                    resolve_cursor_pair(target, tt, target_thread.as_ref()?, max_len)
                })?;
            if target_thread.is_none()
                && let Some(ref q) = quote
                && !q.is_empty()
            {
                let target_str = tt.to_string();
                let slice: String = target_str
                    .chars()
                    .skip(start_pos)
                    .take(end_pos - start_pos)
                    .collect();
                if slice != *q {
                    return None;
                }
            }
            Some((start_pos, end_pos))
        });

        let (new_start, new_end) = if let Some((start_pos, end_pos)) = resolved {
            (
                new_text
                    .get_cursor(start_pos, Side::Right)
                    .or_else(|| new_text.get_cursor(start_pos, Side::Middle)),
                new_text
                    .get_cursor(end_pos, Side::Left)
                    .or_else(|| new_text.get_cursor(end_pos, Side::Middle)),
            )
        } else {
            let collapsed = new_text
                .get_cursor(0, Side::Middle)
                .or_else(|| new_text.get_cursor(0, Side::Right));
            (collapsed.clone(), collapsed)
        };

        let encoded_start = new_start.map_or_else(Vec::new, |c| c.encode());
        let encoded_end = new_end.map_or_else(Vec::new, |c| c.encode());
        thread
            .insert("start", encoded_start)
            .map_err(|e| e.to_string())?;
        thread
            .insert("end", encoded_end)
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Maximum Myers edit distance before falling back to replacing a whole changed span.
const MAX_LINE_DIFF_STEPS: usize = 512;
const MAX_TOKEN_DIFF_STEPS: usize = 512;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SeqOp {
    Equal(usize),
    Delete(usize),
    Insert(usize),
}

/// Shortest edit script between `old` and `new` using bounded Myers diff.
/// Falls back to a single replace of the differing middle span if the edit
/// distance exceeds `max_d`.
fn myers_diff<T: Eq>(old: &[T], new: &[T], max_d: usize) -> Vec<SeqOp> {
    let head = old
        .iter()
        .zip(new.iter())
        .take_while(|(a, b)| a == b)
        .count();
    let tail = old[head..]
        .iter()
        .rev()
        .zip(new[head..].iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    let a = &old[head..old.len() - tail];
    let b = &new[head..new.len() - tail];

    let mut ops = Vec::new();
    if head > 0 {
        ops.push(SeqOp::Equal(head));
    }
    if a.is_empty() {
        if !b.is_empty() {
            ops.push(SeqOp::Insert(b.len()));
        }
    } else if b.is_empty() {
        ops.push(SeqOp::Delete(a.len()));
    } else {
        ops.extend(myers_core(a, b, max_d));
    }
    if tail > 0 {
        ops.push(SeqOp::Equal(tail));
    }
    ops
}

fn myers_core<T: Eq>(old: &[T], new: &[T], max_d: usize) -> Vec<SeqOp> {
    let old_len = old.len();
    let new_len = new.len();
    let limit = (old_len + new_len).min(max_d);

    let mut trace: Vec<Vec<Option<usize>>> = Vec::new();
    // d = 0 snake from (0, 0).
    let mut x0 = 0usize;
    while x0 < old_len && x0 < new_len && old[x0] == new[x0] {
        x0 += 1;
    }
    if x0 == old_len && x0 == new_len {
        return vec![SeqOp::Equal(old_len)];
    }
    trace.push(vec![Some(x0)]);

    let candidates = |prev: &[Option<usize>], step: usize, cur_idx: usize| {
        let down = prev
            .get(cur_idx)
            .copied()
            .flatten()
            .filter(|&px| px + step >= cur_idx && px + step - cur_idx <= new_len);
        let right = cur_idx
            .checked_sub(2)
            .and_then(|i| prev.get(i).copied().flatten())
            .and_then(|px| (px < old_len).then_some(px + 1))
            .filter(|&x| x + step >= cur_idx && x + step - cur_idx <= new_len);
        (down, right)
    };

    let mut found = None;
    'search: for step in 1..=limit {
        let prev = &trace[step - 1];
        let mut cur = vec![None; 2 * step + 1];
        for cur_idx in (0..=2 * step).step_by(2) {
            let (down, right) = candidates(prev, step, cur_idx);
            let Some(mut x) = (match (down, right) {
                (Some(dx), Some(rx)) => Some(dx.max(rx)),
                (Some(dx), None) => Some(dx),
                (None, Some(rx)) => Some(rx),
                (None, None) => None,
            }) else {
                continue;
            };
            let mut y = x + step - cur_idx;
            while x < old_len && y < new_len && old[x] == new[y] {
                x += 1;
                y += 1;
            }
            cur[cur_idx] = Some(x);
            if x == old_len && y == new_len {
                found = Some(step);
                break 'search;
            }
        }
        trace.push(cur);
    }

    let Some(found_d) = found else {
        return vec![SeqOp::Delete(old_len), SeqOp::Insert(new_len)];
    };

    let mut rev_ops = Vec::new();
    let (mut x, mut y) = (old_len, new_len);
    for step in (1..=found_d).rev() {
        let prev = &trace[step - 1];
        let cur_idx = x + step - y;
        let (down, right) = candidates(prev, step, cur_idx);
        if down >= right {
            let prev_x = down.expect("valid Myers down predecessor");
            let prev_y = prev_x + (step - 1) - cur_idx;
            if x > prev_x {
                rev_ops.push(SeqOp::Equal(x - prev_x));
            }
            rev_ops.push(SeqOp::Insert(1));
            x = prev_x;
            y = prev_y;
        } else {
            let rx = right.expect("valid Myers right predecessor");
            let prev_x = rx - 1;
            let prev_y = rx + step - cur_idx;
            if x > rx {
                rev_ops.push(SeqOp::Equal(x - rx));
            }
            rev_ops.push(SeqOp::Delete(1));
            x = prev_x;
            y = prev_y;
        }
    }
    if x > 0 {
        rev_ops.push(SeqOp::Equal(x));
    }
    rev_ops.reverse();

    // Merge consecutive ops of the same kind.
    let mut merged: Vec<SeqOp> = Vec::with_capacity(rev_ops.len());
    for op in rev_ops {
        match (merged.last_mut(), op) {
            (Some(SeqOp::Equal(left)), SeqOp::Equal(right))
            | (Some(SeqOp::Delete(left)), SeqOp::Delete(right))
            | (Some(SeqOp::Insert(left)), SeqOp::Insert(right)) => *left += right,
            _ => merged.push(op),
        }
    }
    merged
}

/// Splits `s` into indivisible word tokens, horizontal whitespace runs, line
/// breaks, and individual punctuation characters so diffs never split a word
/// on coincidental shared letters.
fn tokenize_words(s: &str) -> Vec<&str> {
    let mut tokens = Vec::new();
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let rest = &s[i..];
        let Some(c) = rest.chars().next() else {
            break;
        };
        let end = if c.is_alphanumeric() || c == '_' {
            let mut j = i + c.len_utf8();
            while let Some(next) = s[j..].chars().next() {
                if next.is_alphanumeric() || next == '_' {
                    j += next.len_utf8();
                } else {
                    break;
                }
            }
            j
        } else if c == ' ' || c == '\t' {
            let mut j = i + 1;
            while j < bytes.len() && matches!(bytes[j], b' ' | b'\t') {
                j += 1;
            }
            j
        } else if c == '\r' && bytes.get(i + 1) == Some(&b'\n') {
            i + 2
        } else {
            i + c.len_utf8()
        };
        tokens.push(&s[i..end]);
        i = end;
    }
    tokens
}

#[derive(Debug, Clone, Copy)]
struct SpanEdit {
    old_start: usize,
    old_end: usize,
    new_start: usize,
    new_end: usize,
    equal: bool,
}

fn ops_to_spans(ops: &[SeqOp]) -> Vec<SpanEdit> {
    let mut out: Vec<SpanEdit> = Vec::new();
    let (mut oi, mut ni) = (0usize, 0usize);
    for &op in ops {
        match op {
            SeqOp::Equal(n) => {
                out.push(SpanEdit {
                    old_start: oi,
                    old_end: oi + n,
                    new_start: ni,
                    new_end: ni + n,
                    equal: true,
                });
                oi += n;
                ni += n;
            }
            SeqOp::Delete(n) => {
                if let Some(last) = out.last_mut().filter(|s| !s.equal) {
                    last.old_end += n;
                } else {
                    out.push(SpanEdit {
                        old_start: oi,
                        old_end: oi + n,
                        new_start: ni,
                        new_end: ni,
                        equal: false,
                    });
                }
                oi += n;
            }
            SeqOp::Insert(n) => {
                if let Some(last) = out.last_mut().filter(|s| !s.equal) {
                    last.new_end += n;
                } else {
                    out.push(SpanEdit {
                        old_start: oi,
                        old_end: oi,
                        new_start: ni,
                        new_end: ni + n,
                        equal: false,
                    });
                }
                ni += n;
            }
        }
    }
    out
}

/// Applies a word-token diff for one changed hunk (`old_hunk` -> `new_hunk`)
/// at Unicode scalar offset `cursor`, advancing `cursor` past `new_hunk`.
fn apply_token_hunk(
    text: &LoroText,
    cursor: &mut usize,
    old_hunk: &str,
    new_hunk: &str,
) -> Result<(), String> {
    if old_hunk.is_empty() {
        if !new_hunk.is_empty() {
            text.insert(*cursor, new_hunk).map_err(|e| e.to_string())?;
            *cursor += new_hunk.chars().count();
        }
        return Ok(());
    }
    if new_hunk.is_empty() {
        text.delete(*cursor, old_hunk.chars().count())
            .map_err(|e| e.to_string())?;
        return Ok(());
    }

    let old_toks = tokenize_words(old_hunk);
    let new_toks = tokenize_words(new_hunk);
    let raw_spans = ops_to_spans(&myers_diff(&old_toks, &new_toks, MAX_TOKEN_DIFF_STEPS));

    // Coalesce horizontal-whitespace-only Equal spans flanked by edits on both
    // sides so rewritten sentences replace as one contiguous edit instead of
    // anchoring on coincidental spaces between unrelated words.
    let mut spans: Vec<SpanEdit> = Vec::with_capacity(raw_spans.len());
    for span in raw_spans {
        if !span.equal && spans.len() >= 2 {
            let prev = spans[spans.len() - 1];
            let prev2 = spans[spans.len() - 2];
            let ws_only = prev.equal
                && old_toks[prev.old_start..prev.old_end]
                    .iter()
                    .all(|t| t.bytes().all(|b| matches!(b, b' ' | b'\t')));
            if ws_only && !prev2.equal {
                spans.pop();
                let merged = spans.last_mut().expect("prev2 present");
                merged.old_end = span.old_end;
                merged.new_end = span.new_end;
                continue;
            }
        }
        spans.push(span);
    }

    for span in spans {
        if span.equal {
            let keep_chars: usize = old_toks[span.old_start..span.old_end]
                .iter()
                .map(|t| t.chars().count())
                .sum();
            *cursor += keep_chars;
        } else {
            let del_chars: usize = old_toks[span.old_start..span.old_end]
                .iter()
                .map(|t| t.chars().count())
                .sum();
            if del_chars > 0 {
                text.delete(*cursor, del_chars).map_err(|e| e.to_string())?;
            }
            if span.new_start < span.new_end {
                let inserted: String = new_toks[span.new_start..span.new_end].concat();
                let ins_chars = inserted.chars().count();
                text.insert(*cursor, &inserted).map_err(|e| e.to_string())?;
                *cursor += ins_chars;
            }
        }
    }
    Ok(())
}

/// Replaces the contents of `text` with `target` using a two-level line-then-word
/// diff rather than a character-level diff.
///
/// Character-level diffs (`LoroText::update`) match coincidental letters inside
/// rewritten words, splitting a single rewrite into fragmented operations that
/// mangle concurrent edits and leave comment cursors clinging to stray letters.
/// Diffing lines first keeps untouched lines fast; diffing changed hunks at
/// word-token boundaries preserves comment anchors on untouched words in the
/// same paragraph while replacing rewritten words atomically.
pub fn update_text_by_words(text: &LoroText, target: &str) -> Result<(), String> {
    let current = text.to_string();
    if current == target {
        return Ok(());
    }
    let old_lines: Vec<&str> = current.split_inclusive('\n').collect();
    let new_lines: Vec<&str> = target.split_inclusive('\n').collect();
    let line_spans = ops_to_spans(&myers_diff(&old_lines, &new_lines, MAX_LINE_DIFF_STEPS));

    let mut cursor = 0usize;
    for span in line_spans {
        if span.equal {
            let keep_chars: usize = old_lines[span.old_start..span.old_end]
                .iter()
                .map(|l| l.chars().count())
                .sum();
            cursor += keep_chars;
        } else {
            let old_hunk: String = old_lines[span.old_start..span.old_end].concat();
            let new_hunk: String = new_lines[span.new_start..span.new_end].concat();
            apply_token_hunk(text, &mut cursor, &old_hunk, &new_hunk)?;
        }
    }
    debug_assert_eq!(text.to_string(), target);
    Ok(())
}

fn reconcile_flat_map(current: &LoroMap, target: &LoroMap) -> Result<(), String> {
    let mut target_entries: HashMap<String, LoroValue> = HashMap::new();
    target.for_each(|k, v| {
        if let ValueOrContainer::Value(val) = v {
            target_entries.insert(k.to_owned(), val);
        }
    });
    let mut current_entries: HashMap<String, LoroValue> = HashMap::new();
    current.for_each(|k, v| {
        if let ValueOrContainer::Value(val) = v {
            current_entries.insert(k.to_owned(), val);
        }
    });
    for key in current_entries.keys() {
        if !target_entries.contains_key(key) {
            current.delete(key).map_err(|e| e.to_string())?;
        }
    }
    for (key, val) in target_entries {
        if current_entries.get(&key) != Some(&val) {
            current.insert(&key, val).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// The text of a new project nobody has written in.
pub const STARTER: &str = "= Untitled\n\nStart writing here.\n";

/// Checks a file path of a project: relative, with `/` between its parts,
/// no empty part, no `.` or `..`, no backslash or control character, at
/// most [`PATH_MAX`] bytes. Returns it unchanged, or why it is refused.
pub fn check_path(path: &str) -> Result<String, String> {
    if path.is_empty() || path.len() > PATH_MAX {
        return Err(format!("a path has 1 to {PATH_MAX} bytes"));
    }
    if path.starts_with('/') {
        return Err("a path is relative to the project and does not start with /".into());
    }
    if path.chars().any(|c| c == '\\' || c.is_control()) {
        return Err("a path has no backslash and no control character".into());
    }
    if path
        .split('/')
        .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return Err("a path has no empty part, no . and no ..".into());
    }
    Ok(path.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_stay_inside_the_project() {
        for good in [
            "main.typ",
            "chapters/tides.typ",
            "figures/limpet 2.png",
            "a/b/c.bib",
        ] {
            assert_eq!(check_path(good).as_deref(), Ok(good));
        }
        let long = "x".repeat(PATH_MAX + 1);
        for bad in [
            "",
            "/etc/passwd",
            "../up.typ",
            "a/../b",
            "a//b",
            "./a",
            "a/",
            "a\\b",
            "a\u{0}b",
            long.as_str(),
        ] {
            assert!(check_path(bad).is_err(), "{bad:?}");
        }
    }

    /// The shared fixture: each case gives text in segments with their
    /// marks, and the text of each view.
    #[test]
    fn views_follow_the_shared_fixture() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../tests/fixtures/views.json")).unwrap();
        for case in fixture["cases"].as_array().unwrap() {
            let doc = LoroDoc::new();
            let mut styles = loro::StyleConfigMap::new();
            styles.insert(
                INSERTED.into(),
                loro::StyleConfig {
                    expand: loro::ExpandType::After,
                },
            );
            styles.insert(
                DELETED.into(),
                loro::StyleConfig {
                    expand: loro::ExpandType::None,
                },
            );
            doc.config_text_style(styles);
            let text = doc.get_text("t");
            // The whole text first, then the marks: an `ins` mark grows at
            // its end, so text typed after it would join it.
            let mut marks = Vec::new();
            for segment in case["segments"].as_array().unwrap() {
                let start = text.len_unicode();
                text.insert(start, segment["text"].as_str().unwrap())
                    .unwrap();
                if let Some(mark) = segment["mark"].as_str() {
                    marks.push((start..text.len_unicode(), mark));
                }
            }
            let value = serde_json::json!({"id": "s1", "author": "u", "time": 0}).to_string();
            for (range, mark) in marks {
                text.mark(range, mark, value.clone()).unwrap();
            }
            doc.commit();
            let name = case["name"].as_str().unwrap();
            for (view, key) in [
                (View::Written, "written"),
                (View::Applied, "applied"),
                (View::Original, "original"),
            ] {
                assert_eq!(
                    text_in_view(&text, view),
                    case[key].as_str().unwrap(),
                    "{name}: {key}"
                );
            }
        }
    }

    #[test]
    fn projected_offsets_map_back_to_original_utf16() {
        let doc = LoroDoc::new();
        nisaba_sync::configure_text_styles(&doc);
        let text = doc.get_text("t");
        // Includes non-ASCII surrogate pair (🦀 = 2 UTF-16 code units).
        text.insert(0, "The 🦀crabwhelk hunts.").unwrap();
        let val = serde_json::json!({"id": "s1", "author": "u", "time": 0}).to_string();
        // Unicode offsets: "The " (4), "🦀" (1), "crab" (4), "whelk" (5), " hunts." (7)
        text.mark(4..9, DELETED, val.clone()).unwrap(); // "🦀crab" (UTF-16: 4..10)
        text.mark(9..14, INSERTED, val).unwrap(); // "whelk" (UTF-16: 10..15)
        doc.commit();

        let applied = project_text_in_view(&text, View::Applied);
        assert_eq!(applied.text, "The whelk hunts.");
        // "whelk" in applied is [4, 9) -> original UTF-16 [10, 15)
        assert_eq!(applied.to_original_range(4, 9), (10, 15));
        // "The " in applied is [0, 4) -> original UTF-16 [0, 4)
        assert_eq!(applied.to_original_range(0, 4), (0, 4));
        // "hunts" in applied is [10, 15) -> original UTF-16 [16, 21)
        assert_eq!(applied.to_original_range(10, 15), (16, 21));

        let original = project_text_in_view(&text, View::Original);
        assert_eq!(original.text, "The 🦀crab hunts.");
        // "🦀crab" in original is UTF-16 [4, 10) -> original UTF-16 [4, 10)
        assert_eq!(original.to_original_range(4, 10), (4, 10));
        // "hunts" in original is UTF-16 [11, 16) -> original UTF-16 [16, 21)
        assert_eq!(original.to_original_range(11, 16), (16, 21));
    }

    #[test]
    fn projected_overlapping_ins_and_del_with_astral_emoji() {
        let doc = LoroDoc::new();
        nisaba_sync::configure_text_styles(&doc);
        let text = doc.get_text("t");
        text.insert(0, "Start 🦀hello world! End").unwrap();
        let ins_val = serde_json::json!({"id": "i1", "author": "u1", "time": 10}).to_string();
        let del_val = serde_json::json!({"id": "d1", "author": "u2", "time": 20}).to_string();
        // Unicode offsets: "Start " (6), "🦀hello world!" (13 -> 6..19), "world" (13..18)
        text.mark(6..19, INSERTED, ins_val).unwrap();
        text.mark(13..18, DELETED, del_val).unwrap();
        doc.commit();

        let applied = project_text_in_view(&text, View::Applied);
        assert_eq!(applied.text, "Start 🦀hello ! End");
        // "End" in applied is UTF-16 [16, 19) -> original UTF-16 [21, 24)
        assert_eq!(applied.to_original_range(16, 19), (21, 24));

        let original = project_text_in_view(&text, View::Original);
        assert_eq!(original.text, "Start  End");
        // "End" in original is UTF-16 [7, 10) -> original UTF-16 [21, 24)
        assert_eq!(original.to_original_range(7, 10), (21, 24));
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn restore_deleted_file_reanchors_comment_cursors_and_tracks_prefix_inserts() {
        let doc = LoroDoc::new();
        nisaba_sync::configure_text_styles(&doc);

        // 1. Create file + text.
        let files = doc.get_map(FILES);
        let entry = files.insert_container("f1", LoroMap::new()).unwrap();
        entry.insert("path", "main.typ").unwrap();
        let text = entry.insert_container("text", LoroText::new()).unwrap();
        text.insert(0, "Hello world, crabs live here.").unwrap();
        doc.commit();

        // 2. Create comment thread t1 anchored on "crabs" (Unicode offsets 13..18).
        let threads = doc.get_map(THREADS);
        let t1 = threads.insert_container("t1", LoroMap::new()).unwrap();
        t1.insert("file", "f1").unwrap();
        let s1 = text.get_cursor(13, Side::Right).unwrap();
        let e1 = text.get_cursor(18, Side::Left).unwrap();
        t1.insert("start", s1.encode()).unwrap();
        t1.insert("end", e1.encode()).unwrap();
        t1.insert("quote", "crabs").unwrap();
        t1.insert("resolved", false).unwrap();
        doc.commit();

        // 3. Save checkpoint frontiers.
        let checkpoint_frontiers = doc.oplog_frontiers().encode();

        // 4. Add text after checkpoint and anchor thread t2 on that new text.
        let tail_start = text.len_unicode();
        text.insert(tail_start, " Extra tail.").unwrap();
        doc.commit();
        let t2 = threads.insert_container("t2", LoroMap::new()).unwrap();
        t2.insert("file", "f1").unwrap();
        let s2 = text.get_cursor(tail_start + 7, Side::Right).unwrap();
        let e2 = text.get_cursor(tail_start + 11, Side::Left).unwrap();
        t2.insert("start", s2.encode()).unwrap();
        t2.insert("end", e2.encode()).unwrap();
        t2.insert("quote", "tail").unwrap();
        t2.insert("resolved", false).unwrap();
        doc.commit();

        // 5. Delete the file.
        files.delete("f1").unwrap();
        doc.commit();

        // 6. Restore to the checkpoint.
        let snapshot = doc.export(ExportMode::Snapshot).unwrap();
        let update =
            build_restore_update(&snapshot, &checkpoint_frontiers, None, |_| Ok(true)).unwrap();
        assert!(!update.is_empty());
        doc.import(&update).unwrap();

        // 7. Insert prefix text into the newly restored LoroText container.
        let ValueOrContainer::Container(loro::Container::Map(restored_entry)) =
            doc.get_map(FILES).get("f1").unwrap()
        else {
            panic!("restored file entry missing");
        };
        let ValueOrContainer::Container(loro::Container::Text(restored_text)) =
            restored_entry.get("text").unwrap()
        else {
            panic!("restored file text missing");
        };
        let prefix = "PREFIX: ";
        restored_text.insert(0, prefix).unwrap();
        doc.commit();

        // 8. Verify t1 moved by prefix length and still anchors "crabs" on the new container.
        let ValueOrContainer::Container(loro::Container::Map(t1_after)) =
            doc.get_map(THREADS).get("t1").unwrap()
        else {
            panic!("t1 missing");
        };
        let ValueOrContainer::Value(LoroValue::Binary(s1_bytes)) = t1_after.get("start").unwrap()
        else {
            panic!("t1 start missing");
        };
        let ValueOrContainer::Value(LoroValue::Binary(e1_bytes)) = t1_after.get("end").unwrap()
        else {
            panic!("t1 end missing");
        };
        let c_start = Cursor::decode(&s1_bytes).unwrap();
        let c_end = Cursor::decode(&e1_bytes).unwrap();
        assert_eq!(c_start.container, restored_text.id());
        assert_eq!(c_end.container, restored_text.id());
        let p_start = doc.get_cursor_pos(&c_start).unwrap().current.pos;
        let p_end = doc.get_cursor_pos(&c_end).unwrap().current.pos;
        assert_eq!(p_start, 13 + prefix.chars().count());
        assert_eq!(p_end, 18 + prefix.chars().count());
        let full = restored_text.to_string();
        let anchored: String = full.chars().skip(p_start).take(p_end - p_start).collect();
        assert_eq!(anchored, "crabs");

        // 9. Verify t2 (created after checkpoint on text not in checkpoint) collapsed to 0..0 on the new container.
        let ValueOrContainer::Container(loro::Container::Map(t2_after)) =
            doc.get_map(THREADS).get("t2").unwrap()
        else {
            panic!("t2 missing");
        };
        let ValueOrContainer::Value(LoroValue::Binary(s2_bytes)) = t2_after.get("start").unwrap()
        else {
            panic!("t2 start missing");
        };
        let ValueOrContainer::Value(LoroValue::Binary(e2_bytes)) = t2_after.get("end").unwrap()
        else {
            panic!("t2 end missing");
        };
        let post_start_cursor = Cursor::decode(&s2_bytes).unwrap();
        let post_end_cursor = Cursor::decode(&e2_bytes).unwrap();
        assert_eq!(post_start_cursor.container, restored_text.id());
        assert_eq!(post_end_cursor.container, restored_text.id());
        let post_start_pos = doc.get_cursor_pos(&post_start_cursor).unwrap().current.pos;
        let post_end_pos = doc.get_cursor_pos(&post_end_cursor).unwrap().current.pos;
        assert_eq!(
            post_start_pos, post_end_pos,
            "t2 should collapse so it shows under Text removed"
        );

        // 10. Second delete -> restore cycle against the same checkpoint still preserves t1's anchor!
        doc.get_map(FILES).delete("f1").unwrap();
        doc.commit();
        let snap2 = doc.export(ExportMode::Snapshot).unwrap();
        let upd2 = build_restore_update(&snap2, &checkpoint_frontiers, None, |_| Ok(true)).unwrap();
        doc.import(&upd2).unwrap();
        let ValueOrContainer::Container(loro::Container::Map(restored_entry2)) =
            doc.get_map(FILES).get("f1").unwrap()
        else {
            panic!("restored file entry 2 missing");
        };
        let ValueOrContainer::Container(loro::Container::Text(restored_text2)) =
            restored_entry2.get("text").unwrap()
        else {
            panic!("restored file text 2 missing");
        };
        let ValueOrContainer::Container(loro::Container::Map(t1_after2)) =
            doc.get_map(THREADS).get("t1").unwrap()
        else {
            panic!("t1 missing after second restore");
        };
        let c_start2 = Cursor::decode(&map_binary(&t1_after2, "start").unwrap()).unwrap();
        let c_end2 = Cursor::decode(&map_binary(&t1_after2, "end").unwrap()).unwrap();
        assert_eq!(c_start2.container, restored_text2.id());
        assert_eq!(c_end2.container, restored_text2.id());
        let p_start2 = doc.get_cursor_pos(&c_start2).unwrap().current.pos;
        let p_end2 = doc.get_cursor_pos(&c_end2).unwrap().current.pos;
        let full2 = restored_text2.to_string();
        let anchored2: String = full2
            .chars()
            .skip(p_start2)
            .take(p_end2 - p_start2)
            .collect();
        assert_eq!(anchored2, "crabs");
    }

    #[test]
    fn pdf_review_data_projects_comment_and_suggestion_offsets_per_view() {
        let doc = LoroDoc::new();
        nisaba_sync::configure_text_styles(&doc);
        let files = doc.get_map(FILES);
        let entry = files.insert_container("f1", LoroMap::new()).unwrap();
        entry.insert("path", "main.typ").unwrap();
        let text = entry.insert_container("text", LoroText::new()).unwrap();
        // Original text with astral emoji and tracked changes BEFORE the anchored target.
        // "A " (2 u16), "🦀old" (5 u16, 4 chars), "new!" (4 u16), " keep " (6 u16), "TARGET" (6 u16)
        text.insert(0, "A 🦀oldnew! keep TARGET").unwrap();
        let del_val = serde_json::json!({"id": "d1", "author": "u1", "time": 1}).to_string();
        let ins_val = serde_json::json!({"id": "i1", "author": "u2", "time": 2}).to_string();
        text.mark(2..6, DELETED, del_val).unwrap(); // "🦀old" -> UTF-16 [2, 7)
        text.mark(6..10, INSERTED, ins_val).unwrap(); // "new!" -> UTF-16 [7, 11)
        doc.commit();

        let full = text.to_string();
        let target_byte = full.find("TARGET").unwrap();
        let target_char = full[..target_byte].chars().count();
        let target_char_end = target_char + "TARGET".chars().count();
        let target_u16_s = full[..target_byte].encode_utf16().count();
        let target_u16_e = target_u16_s + "TARGET".len();

        let threads = doc.get_map(THREADS);
        let thread = threads.insert_container("t1", LoroMap::new()).unwrap();
        thread.insert("file", "f1").unwrap();
        thread
            .insert(
                "start",
                text.get_cursor(target_char, Side::Right).unwrap().encode(),
            )
            .unwrap();
        thread
            .insert(
                "end",
                text.get_cursor(target_char_end, Side::Left)
                    .unwrap()
                    .encode(),
            )
            .unwrap();
        thread.insert("quote", "TARGET").unwrap();
        thread.insert("resolved", false).unwrap();
        doc.commit();

        let names = HashMap::new();

        // Written: unprojected original UTF-16 coordinates.
        let (written_files, written_proj) = files_in_view_projected(&doc, View::Written);
        let (w_comments, w_suggs) = pdf_review_data(&doc, &names, &written_proj);
        assert_eq!(
            (w_comments[0].start_utf16, w_comments[0].end_utf16),
            (target_u16_s, target_u16_e)
        );
        let w_text = written_files[0].text.as_deref().unwrap();
        assert_eq!(
            slice_utf16(w_text, w_comments[0].start_utf16, w_comments[0].end_utf16),
            "TARGET"
        );
        let w_ins = w_suggs.iter().find(|s| s.kind == "ins").unwrap();
        assert_eq!(
            slice_utf16(w_text, w_ins.start_utf16, w_ins.end_utf16),
            "new!"
        );

        // Applied: "🦀old" (5 UTF-16 units) dropped -> TARGET shifts left by 5.
        let (applied_files, applied_proj) = files_in_view_projected(&doc, View::Applied);
        let (a_comments, a_suggs) = pdf_review_data(&doc, &names, &applied_proj);
        let a_text = applied_files[0].text.as_deref().unwrap();
        assert_eq!(a_text, "A new! keep TARGET");
        assert_eq!(
            (a_comments[0].start_utf16, a_comments[0].end_utf16),
            (target_u16_s - 5, target_u16_e - 5)
        );
        assert_eq!(
            slice_utf16(a_text, a_comments[0].start_utf16, a_comments[0].end_utf16),
            "TARGET"
        );
        let a_ins = a_suggs.iter().find(|s| s.kind == "ins").unwrap();
        assert_eq!(
            slice_utf16(a_text, a_ins.start_utf16, a_ins.end_utf16),
            "new!"
        );

        // Original: "new!" (4 UTF-16 units) dropped -> TARGET shifts left by 4.
        let (orig_files, orig_proj) = files_in_view_projected(&doc, View::Original);
        let (o_comments, o_suggs) = pdf_review_data(&doc, &names, &orig_proj);
        let o_text = orig_files[0].text.as_deref().unwrap();
        assert_eq!(o_text, "A 🦀old keep TARGET");
        assert_eq!(
            (o_comments[0].start_utf16, o_comments[0].end_utf16),
            (target_u16_s - 4, target_u16_e - 4)
        );
        assert_eq!(
            slice_utf16(o_text, o_comments[0].start_utf16, o_comments[0].end_utf16),
            "TARGET"
        );
        let o_del = o_suggs.iter().find(|s| s.kind == "del").unwrap();
        assert_eq!(
            slice_utf16(o_text, o_del.start_utf16, o_del.end_utf16),
            "🦀old"
        );
    }

    fn slice_utf16(text: &str, start: usize, end: usize) -> String {
        let units: Vec<u16> = text.encode_utf16().collect();
        String::from_utf16(&units[start..end]).unwrap()
    }

    #[test]
    fn update_text_by_words_prevents_mid_word_interleaving_on_concurrent_edits() {
        let base = LoroDoc::new();
        base.set_peer_id(1).unwrap();
        base.get_text("t")
            .insert(0, "We show that our method outperforms baseline.\n")
            .unwrap();
        base.commit();

        // Disk/Git rewrites the entire sentence.
        let disk = base.fork();
        disk.set_peer_id(2).unwrap();
        update_text_by_words(
            &disk.get_text("t"),
            "This paper demonstrates improved accuracy.\n",
        )
        .unwrap();
        disk.commit();
        let u_disk = disk.export(ExportMode::updates(&base.oplog_vv())).unwrap();

        // Concurrently, a browser user inserts "novel " before "method".
        let browser = base.fork();
        browser.set_peer_id(3).unwrap();
        browser.get_text("t").insert(17, "novel ").unwrap();
        browser.commit();
        let u_browser = browser
            .export(ExportMode::updates(&base.oplog_vv()))
            .unwrap();

        let merged = base.fork();
        merged.import(&u_disk).unwrap();
        merged.import(&u_browser).unwrap();
        let out = merged.get_text("t").to_string();
        assert!(
            out.contains("This paper demonstrates improved accuracy"),
            "rewritten sentence was split mid-word by concurrent edit: {out:?}"
        );
        assert!(
            out.contains("novel "),
            "concurrent browser insert was lost or split: {out:?}"
        );
        assert!(
            !out.contains("improvnovel"),
            "mid-word mangling occurred: {out:?}"
        );
    }

    #[test]
    fn update_text_by_words_preserves_paragraph_anchors_and_collapses_replaced_word_anchors() {
        let doc = LoroDoc::new();
        doc.set_peer_id(1).unwrap();
        let text = doc.get_text("t");
        let original = "The quick brown fox jumps over the lazy dog.\n";
        text.insert(0, original).unwrap();
        doc.commit();

        // Anchor 1 on untouched phrase in the SAME line ("lazy dog").
        let keep_start = original.find("lazy dog").unwrap();
        let keep_c1 = text.get_cursor(keep_start, Side::Right).unwrap();
        let keep_c2 = text.get_cursor(keep_start + 8, Side::Left).unwrap();

        // Anchor 2 on a replaced word ("brown").
        let repl_start = original.find("brown").unwrap();
        let repl_c1 = text.get_cursor(repl_start, Side::Right).unwrap();
        let repl_c2 = text.get_cursor(repl_start + 5, Side::Left).unwrap();

        update_text_by_words(&text, "The rapid orange cat jumps over the lazy dog.\n").unwrap();
        doc.commit();

        let updated = text.to_string();
        assert_eq!(updated, "The rapid orange cat jumps over the lazy dog.\n");

        // Untouched phrase in the same soft-wrapped paragraph stays anchored.
        let ks = doc.get_cursor_pos(&keep_c1).unwrap().current.pos;
        let ke = doc.get_cursor_pos(&keep_c2).unwrap().current.pos;
        assert_eq!(
            updated.chars().skip(ks).take(ke - ks).collect::<String>(),
            "lazy dog"
        );

        // Replaced word collapses cleanly instead of clinging to coincidental shared letters ('r', 'o').
        let rs = doc.get_cursor_pos(&repl_c1).unwrap().current.pos;
        let re = doc.get_cursor_pos(&repl_c2).unwrap().current.pos;
        assert_eq!(rs, re, "replaced word anchor clung to stray letters");
    }

    #[test]
    fn update_text_by_words_round_trips_edge_cases() {
        let cases = [
            ("", ""),
            ("", "hello"),
            ("hello", ""),
            ("foo bar", "foo   bar"),
            ("a\r\nb\r\nc", "a\r\nB\r\nc"),
            ("🦀 café αβγ", "🦀 cafe αβδ!"),
            (
                "line1\nline2\nline3\n",
                "line0\nline1\nline2 edited\nline4\n",
            ),
            (
                "#cite(<smith2020>) and #cite(<doe2021>)",
                "#cite(<jones2024>) and #cite(<doe2021>)",
            ),
        ];
        for (before, after) in cases {
            let doc = LoroDoc::new();
            let text = doc.get_text("t");
            if !before.is_empty() {
                text.insert(0, before).unwrap();
                doc.commit();
            }
            update_text_by_words(&text, after).unwrap();
            assert_eq!(
                text.to_string(),
                after,
                "failed for {before:?} -> {after:?}"
            );
        }
    }
}
