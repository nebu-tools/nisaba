//! How a project lives inside its Loro document.
//!
//! One Loro document holds a whole project. Its `files` map is keyed by a
//! random file id; each entry is a map with a `path` and either a `text`
//! container (a source file) or a `hash` (an asset whose bytes are on disk).
//! Random ids mean two people who create a file at once get two entries,
//! never one entry that silently drops the other's text.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use loro::{
    ExportMode, Frontiers, LoroDoc, LoroMap, LoroText, LoroValue, TextDelta, UpdateOptions,
    ValueOrContainer, VersionVector,
};

use crate::api::{CheckpointFileDiff, CheckpointFileStatus, FileEntry, View};
use crate::limits::PATH_MAX;

pub const FILES: &str = "files";
pub const REFERENCES: &str = "references";
pub const SETTINGS: &str = "settings";

/// Reads the project's `references` map and renders it as Hayagriva YAML
/// (`references.yml`) using `pinakes`. Returns `None` when the map has no
/// valid references.
#[must_use]
pub fn references_yml(doc: &LoroDoc) -> Option<String> {
    let mut entries: Vec<(String, String)> = Vec::new();
    doc.get_map(REFERENCES).for_each(|id, value| {
        if let ValueOrContainer::Value(LoroValue::String(json)) = value {
            entries.push((id.to_owned(), json.to_string()));
        }
    });
    if entries.is_empty() {
        return None;
    }
    let yml = nisaba_compile_core::references::hayagriva_from_csl(
        entries
            .iter()
            .map(|(id, json)| (id.as_str(), json.as_str())),
    );
    (!yml.is_empty()).then_some(yml)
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

/// Forks `current` at `frontiers_bytes` and computes both the files at that
/// checkpoint and a per-file diff against `current`.
pub fn diff_checkpoint(
    current: &LoroDoc,
    frontiers_bytes: &[u8],
) -> Result<(Vec<FileEntry>, Vec<CheckpointFileDiff>), String> {
    let frontiers = Frontiers::decode(frontiers_bytes).map_err(|e| e.to_string())?;
    let forked = current.fork_at(&frontiers).map_err(|e| e.to_string())?;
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
/// state at `frontiers_bytes` without rewinding history.
pub fn build_restore_update(
    snapshot: &[u8],
    frontiers_bytes: &[u8],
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
    let target = doc
        .fork_at(&frontiers)
        .map_err(|e| RestoreError::Internal(e.to_string()))?;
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

    // Reconcile `files` map.
    let files_map = doc.get_map(FILES);
    let mut current_ids = Vec::new();
    files_map.for_each(|id, _| current_ids.push(id.to_owned()));
    for id in current_ids {
        if !target_files.contains_key(&id) {
            files_map
                .delete(&id)
                .map_err(|e| RestoreError::Internal(e.to_string()))?;
        }
    }

    for (id, tf) in target_files {
        let existing_entry = match files_map.get(&id) {
            Some(ValueOrContainer::Container(loro::Container::Map(m))) => Some(m),
            _ => None,
        };
        let entry = match existing_entry {
            Some(m) => m,
            None => files_map
                .insert_container(&id, LoroMap::new())
                .map_err(|e| RestoreError::Internal(e.to_string()))?,
        };
        let cur_path = match entry.get("path") {
            Some(ValueOrContainer::Value(LoroValue::String(p))) => Some(p.to_string()),
            _ => None,
        };
        if cur_path.as_deref() != Some(tf.path.as_str()) {
            entry
                .insert("path", tf.path.as_str())
                .map_err(|e| RestoreError::Internal(e.to_string()))?;
        }
        if let Some(target_text) = tf.text {
            if entry.get("hash").is_some() {
                entry
                    .delete("hash")
                    .map_err(|e| RestoreError::Internal(e.to_string()))?;
            }
            let text_container = match entry.get("text") {
                Some(ValueOrContainer::Container(loro::Container::Text(t))) => t,
                _ => entry
                    .insert_container("text", LoroText::new())
                    .map_err(|e| RestoreError::Internal(e.to_string()))?,
            };
            if text_container.to_string() != target_text {
                text_container
                    .update(&target_text, UpdateOptions::default())
                    .map_err(|e| RestoreError::Internal(e.to_string()))?;
            }
            sync_text_marks(&text_container, &tf.marks).map_err(RestoreError::Internal)?;
        } else if let Some(target_hash) = tf.hash {
            if entry.get("text").is_some() {
                entry
                    .delete("text")
                    .map_err(|e| RestoreError::Internal(e.to_string()))?;
            }
            let cur_hash = match entry.get("hash") {
                Some(ValueOrContainer::Value(LoroValue::String(h))) => Some(h.to_string()),
                _ => None,
            };
            if cur_hash.as_deref() != Some(target_hash.as_str()) {
                entry
                    .insert("hash", target_hash.as_str())
                    .map_err(|e| RestoreError::Internal(e.to_string()))?;
            }
        }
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
}
