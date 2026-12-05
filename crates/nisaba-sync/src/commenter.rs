//! Commenter update validation and rich-text mark style configuration.
//!
//! DESIGN.md section 5:
//! Commenters may only suggest and comment. Each update from a commenter is
//! checked against the room's current document state before it is written:
//! - Text may be added only inside a new `ins` mark authored by that commenter.
//! - Text may be removed only inside that commenter's own `ins` marks.
//! - `del` marks may be added (or one's own `del` marks removed on undo) by
//!   that commenter; existing `ins` marks may not be altered or stripped.
//! - Under `threads`, the commenter may create new threads with messages
//!   authored by themselves, append messages authored by themselves, edit
//!   their own messages' `body`/`edited` fields, and toggle `resolved` on
//!   threads they started.
//! - Any other mutation (file tree, settings, references, forged authorship,
//!   deleting others' text or comments, etc.) is refused with close code 4003.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use loro::event::{Diff, ListDiffItem};
use loro::{
    Container, ContainerID, ContainerTrait, ExpandType, Index, LoroDoc, LoroMap, LoroText,
    LoroValue, StyleConfig, StyleConfigMap, TextDelta, ValueOrContainer,
};
use serde::Deserialize;

use crate::error::SyncError;

/// The mark key for a suggested insertion.
pub const INSERTED: &str = "ins";
/// The mark key for a suggested deletion.
pub const DELETED: &str = "del";

/// Configures the rich-text mark expansion rules on a Loro document.
///
/// `ins` expands at its end so typing at the end of a suggestion extends it.
/// `del` never expands.
pub fn configure_text_styles(doc: &LoroDoc) {
    let mut styles = StyleConfigMap::new();
    styles.insert(
        INSERTED.into(),
        StyleConfig {
            expand: ExpandType::After,
        },
    );
    styles.insert(
        DELETED.into(),
        StyleConfig {
            expand: ExpandType::None,
        },
    );
    doc.config_text_style(styles);
}

#[derive(Debug, Deserialize)]
struct MarkPayload {
    id: String,
    author: String,
    #[allow(dead_code)]
    time: i64,
}

fn parse_mark(value: &LoroValue) -> Option<MarkPayload> {
    let LoroValue::String(raw) = value else {
        return None;
    };
    let parsed: MarkPayload = serde_json::from_str(raw).ok()?;
    if parsed.id.is_empty() || parsed.author.is_empty() {
        return None;
    }
    Some(parsed)
}

fn mark_author_fx<S: std::hash::BuildHasher>(
    attrs: Option<&HashMap<String, LoroValue, S>>,
    key: &str,
) -> Option<String> {
    let val = attrs?.get(key)?;
    if matches!(val, LoroValue::Null) {
        return None;
    }
    parse_mark(val).map(|m| m.author)
}

/// A run of characters in a text before the update, with its `ins` and `del` authors.
struct BeforeRun {
    len: usize,
    ins_author: Option<String>,
    del_author: Option<String>,
}

fn before_runs(text: &LoroText) -> Vec<BeforeRun> {
    let mut runs = Vec::new();
    for delta in text.to_delta() {
        if let TextDelta::Insert { insert, attributes } = delta {
            let len = insert.chars().count();
            if len == 0 {
                continue;
            }
            let ins_author = mark_author_fx(attributes.as_ref(), INSERTED);
            let del_author = mark_author_fx(attributes.as_ref(), DELETED);
            runs.push(BeforeRun {
                len,
                ins_author,
                del_author,
            });
        }
    }
    runs
}

/// Checks every character in `[start, start + len)` of `runs` against `pred`.
fn all_in_range(
    runs: &[BeforeRun],
    start: usize,
    len: usize,
    pred: impl Fn(&BeforeRun) -> bool,
) -> bool {
    if len == 0 {
        return true;
    }
    let end = start.saturating_add(len);
    let mut pos = 0usize;
    let mut covered = 0usize;
    for run in runs {
        let run_end = pos + run.len;
        let overlap_start = start.max(pos);
        let overlap_end = end.min(run_end);
        if overlap_start < overlap_end {
            if !pred(run) {
                return false;
            }
            covered += overlap_end - overlap_start;
        }
        pos = run_end;
        if pos >= end {
            break;
        }
    }
    covered == len
}

fn check_text_deltas(before_text: &LoroText, deltas: &[TextDelta], user_id: &str) -> bool {
    let runs = before_runs(before_text);
    let mut pos = 0usize;
    for delta in deltas {
        match delta {
            TextDelta::Insert { insert, attributes } => {
                let Some(attrs) = attributes.as_ref() else {
                    return false;
                };
                // Must have an `ins` mark authored by `user_id` and no disallowed keys.
                let mut has_own_ins = false;
                for (key, val) in attrs {
                    match key.as_str() {
                        INSERTED => {
                            if let Some(m) = parse_mark(val)
                                && m.author == user_id
                            {
                                has_own_ins = true;
                            } else {
                                return false;
                            }
                        }
                        DELETED => {
                            if !matches!(val, LoroValue::Null) {
                                return false;
                            }
                        }
                        _ => return false,
                    }
                }
                if !insert.is_empty() && !has_own_ins {
                    return false;
                }
            }
            TextDelta::Delete { delete } => {
                // Commenter may delete ONLY text inside their own `ins` mark.
                if !all_in_range(&runs, pos, *delete, |r| {
                    r.ins_author.as_deref() == Some(user_id)
                }) {
                    return false;
                }
                pos += *delete;
            }
            TextDelta::Retain { retain, attributes } => {
                if let Some(attrs) = attributes.as_ref() {
                    for (key, val) in attrs {
                        match key.as_str() {
                            DELETED => {
                                if matches!(val, LoroValue::Null) {
                                    // Removing a `del` mark is allowed only on the commenter's own `del` mark (undo).
                                    if !all_in_range(&runs, pos, *retain, |r| {
                                        r.del_author.as_deref() == Some(user_id)
                                    }) {
                                        return false;
                                    }
                                } else {
                                    // Adding a `del` mark authored by `user_id`, without overwriting another author's `del`.
                                    let Some(m) = parse_mark(val) else {
                                        return false;
                                    };
                                    if m.author != user_id {
                                        return false;
                                    }
                                    if !all_in_range(&runs, pos, *retain, |r| {
                                        r.del_author.is_none()
                                            || r.del_author.as_deref() == Some(user_id)
                                    }) {
                                        return false;
                                    }
                                }
                            }
                            // Commenters may never strip, forge, or alter `ins` marks on existing text.
                            _ => return false,
                        }
                    }
                }
                pos += *retain;
            }
        }
    }
    true
}

fn is_valid_message(msg: &LoroMap, expected_author: &str) -> bool {
    let mut has_id = false;
    let mut has_author = false;
    let mut has_time = false;
    let mut has_body = false;
    let mut ok = true;
    msg.for_each(|k, v| {
        if !ok {
            return;
        }
        match (k, v) {
            ("id", ValueOrContainer::Value(LoroValue::String(s))) if !s.is_empty() => {
                has_id = true;
            }
            ("author", ValueOrContainer::Value(LoroValue::String(s)))
                if s.as_str() == expected_author =>
            {
                has_author = true;
            }
            ("time", ValueOrContainer::Value(LoroValue::I64(_) | LoroValue::Double(_))) => {
                has_time = true;
            }
            ("body", ValueOrContainer::Value(LoroValue::String(_))) => {
                has_body = true;
            }
            ("edited", ValueOrContainer::Value(LoroValue::Bool(_))) => {}
            _ => ok = false,
        }
    });
    ok && has_id && has_author && has_time && has_body
}

fn thread_starter(thread: &LoroMap) -> Option<String> {
    let Some(ValueOrContainer::Container(Container::List(messages))) = thread.get("messages")
    else {
        return None;
    };
    let Some(ValueOrContainer::Container(Container::Map(first))) = messages.get(0) else {
        return None;
    };
    match first.get("author") {
        Some(ValueOrContainer::Value(LoroValue::String(author))) => Some(author.to_string()),
        _ => None,
    }
}

fn is_valid_new_thread(thread: &LoroMap, user_id: &str) -> bool {
    let mut has_file = false;
    let mut has_start = false;
    let mut has_end = false;
    let mut has_quote = false;
    let mut has_resolved = false;
    let mut has_messages = false;
    let mut ok = true;
    thread.for_each(|k, v| {
        if !ok {
            return;
        }
        match (k, v) {
            ("file", ValueOrContainer::Value(LoroValue::String(s))) if !s.is_empty() => {
                has_file = true;
            }
            ("start", ValueOrContainer::Value(LoroValue::Binary(_))) => {
                has_start = true;
            }
            ("end", ValueOrContainer::Value(LoroValue::Binary(_))) => {
                has_end = true;
            }
            ("quote", ValueOrContainer::Value(LoroValue::String(_))) => {
                has_quote = true;
            }
            ("resolved", ValueOrContainer::Value(LoroValue::Bool(_))) => {
                has_resolved = true;
            }
            ("messages", ValueOrContainer::Container(Container::List(list))) => {
                has_messages = true;
                if list.is_empty() {
                    ok = false;
                    return;
                }
                for i in 0..list.len() {
                    if let Some(ValueOrContainer::Container(Container::Map(m))) = list.get(i) {
                        if !is_valid_message(&m, user_id) {
                            ok = false;
                            return;
                        }
                    } else {
                        ok = false;
                        return;
                    }
                }
            }
            _ => ok = false,
        }
    });
    ok && has_file && has_start && has_end && has_quote && has_resolved && has_messages
}

fn existing_file_text(doc: &LoroDoc, file_id: &str) -> Option<LoroText> {
    let files = doc.get_map("files");
    let ValueOrContainer::Container(Container::Map(entry)) = files.get(file_id)? else {
        return None;
    };
    let ValueOrContainer::Container(Container::Text(text)) = entry.get("text")? else {
        return None;
    };
    Some(text)
}

fn existing_thread_map(doc: &LoroDoc, thread_id: &str) -> Option<LoroMap> {
    let threads = doc.get_map("threads");
    let ValueOrContainer::Container(Container::Map(thread)) = threads.get(thread_id)? else {
        return None;
    };
    Some(thread)
}

/// Checks whether `update` is allowed for a commenter with account `user_id`
/// against the room's current document `before`.
///
/// Does not mutate `before`. Returns `Err(SyncError::Forbidden)` on any
/// disallowed change.
#[expect(
    clippy::too_many_lines,
    reason = "single exhaustive dispatch over every allowed commenter event"
)]
pub fn check_commenter_update(
    before: &LoroDoc,
    update: &[u8],
    user_id: &str,
) -> Result<(), SyncError> {
    let after = before.fork();
    configure_text_styles(&after);

    let allowed = Arc::new(Mutex::new(true));
    let new_threads = Arc::new(Mutex::new(HashSet::<String>::new()));
    let before_snap = before.fork();
    configure_text_styles(&before_snap);

    let allowed_cb = Arc::clone(&allowed);
    let new_threads_cb = Arc::clone(&new_threads);
    let uid = user_id.to_owned();
    let _sub = after.subscribe_root(Arc::new(move |event| {
        let user_id = uid.as_str();
        let mut ok = allowed_cb
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !*ok {
            return;
        }
        let mut created_threads = new_threads_cb
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for diff in &event.events {
            let valid = match diff.path {
                // Root `threads` map: may only insert new thread maps.
                [(ContainerID::Root { name, .. }, Index::Key(root))]
                    if name.as_str() == "threads" && root.as_str() == "threads" =>
                {
                    let Diff::Map(map_delta) = &diff.diff else {
                        *ok = false;
                        return;
                    };
                    let mut all_ok = true;
                    for (thread_id, val) in &map_delta.updated {
                        // Cannot delete or overwrite an existing thread.
                        if existing_thread_map(&before_snap, thread_id).is_some() {
                            all_ok = false;
                            break;
                        }
                        let Some(ValueOrContainer::Container(Container::Map(thread))) = val else {
                            all_ok = false;
                            break;
                        };
                        if !is_valid_new_thread(thread, user_id) {
                            all_ok = false;
                            break;
                        }
                        created_threads.insert(thread_id.to_string());
                    }
                    all_ok
                }
                // `files/<file_id>/text`: tracked changes only.
                [
                    (ContainerID::Root { name, .. }, Index::Key(_)),
                    (_, Index::Key(file_id)),
                    (_, Index::Key(field)),
                ] if name.as_str() == "files" && field.as_str() == "text" => {
                    let Diff::Text(deltas) = &diff.diff else {
                        *ok = false;
                        return;
                    };
                    let Some(before_text) = existing_file_text(&before_snap, file_id) else {
                        *ok = false;
                        return;
                    };
                    check_text_deltas(&before_text, deltas, user_id)
                }
                // `threads/<thread_id>`: existing thread may only toggle `resolved` by starter.
                [
                    (ContainerID::Root { name, .. }, Index::Key(_)),
                    (_, Index::Key(thread_id)),
                ] if name.as_str() == "threads" => {
                    if created_threads.contains(thread_id.as_str()) {
                        true
                    } else if let Some(before_thread) =
                        existing_thread_map(&before_snap, thread_id)
                    {
                        let Diff::Map(map_delta) = &diff.diff else {
                            *ok = false;
                            return;
                        };
                        let is_starter =
                            thread_starter(&before_thread).as_deref() == Some(user_id);
                        is_starter
                            && map_delta.updated.iter().all(|(k, v)| {
                                *k == "resolved"
                                    && matches!(
                                        v,
                                        Some(ValueOrContainer::Value(LoroValue::Bool(_)))
                                    )
                            })
                    } else {
                        false
                    }
                }
                // `threads/<thread_id>/messages`: may only append/insert own messages.
                [
                    (ContainerID::Root { name, .. }, Index::Key(_)),
                    (_, Index::Key(thread_id)),
                    (_, Index::Key(field)),
                ] if name.as_str() == "threads" && field.as_str() == "messages" => {
                    if created_threads.contains(thread_id.as_str()) {
                        true
                    } else if existing_thread_map(&before_snap, thread_id).is_some() {
                        let Diff::List(items) = &diff.diff else {
                            *ok = false;
                            return;
                        };
                        items.iter().all(|item| match item {
                            ListDiffItem::Retain { .. } => true,
                            ListDiffItem::Insert { insert, .. } => insert.iter().all(|v| {
                                matches!(
                                    v,
                                    ValueOrContainer::Container(Container::Map(m))
                                        if is_valid_message(m, user_id)
                                )
                            }),
                            ListDiffItem::Delete { .. } => false,
                        })
                    } else {
                        false
                    }
                }
                // `threads/<thread_id>/messages/<idx>`: may only edit own message's `body`/`edited`.
                [
                    (ContainerID::Root { name, .. }, Index::Key(_)),
                    (_, Index::Key(thread_id)),
                    (_, Index::Key(field)),
                    (_, Index::Seq(idx)),
                ] if name.as_str() == "threads" && field.as_str() == "messages" => {
                    if created_threads.contains(thread_id.as_str()) {
                        true
                    } else if let Some(before_thread) =
                        existing_thread_map(&before_snap, thread_id)
                    {
                        let Diff::Map(map_delta) = &diff.diff else {
                            *ok = false;
                            return;
                        };
                        let Some(ValueOrContainer::Container(Container::List(msgs))) =
                            before_thread.get("messages")
                        else {
                            *ok = false;
                            return;
                        };
                        // If the message did not exist in `before`, it was inserted in this same
                        // update and is validated by the post-state check below.
                        let Some(ValueOrContainer::Container(Container::Map(before_msg))) =
                            msgs.get(*idx)
                        else {
                            return;
                        };
                        let is_author = matches!(
                            before_msg.get("author"),
                            Some(ValueOrContainer::Value(LoroValue::String(a))) if a.as_str() == user_id
                        );
                        is_author
                            && map_delta.updated.iter().all(|(k, v)| match k.as_ref() {
                                "body" => {
                                    matches!(v, Some(ValueOrContainer::Value(LoroValue::String(_))))
                                }
                                "edited" => {
                                    matches!(v, Some(ValueOrContainer::Value(LoroValue::Bool(_))))
                                }
                                _ => false,
                            })
                    } else {
                        false
                    }
                }
                // Anything else (files map, file entry maps, settings, references, unknown roots): forbidden.
                _ => false,
            };
            if !valid {
                *ok = false;
                return;
            }
        }
    }));

    after.import(update)?;

    // Also verify post-state of any newly created threads and all messages in existing threads
    // that were modified, ensuring no newly-inserted message slipped through without valid author.
    let ok = *allowed
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if !ok {
        return Err(SyncError::Forbidden);
    }

    // Final invariant check on any thread created or touched: every message added in `after`
    // that wasn't in `before` must be authored by `user_id`.
    let before_threads = before.get_map("threads");
    let after_threads = after.get_map("threads");
    let mut post_ok = true;
    after_threads.for_each(|tid, val| {
        if !post_ok {
            return;
        }
        let ValueOrContainer::Container(Container::Map(after_t)) = val else {
            if before_threads.get(tid).is_none() {
                post_ok = false;
            }
            return;
        };
        let Some(ValueOrContainer::Container(Container::Map(before_t))) = before_threads.get(tid)
        else {
            if !is_valid_new_thread(&after_t, user_id) {
                post_ok = false;
            }
            return;
        };
        let mut before_ids = HashSet::new();
        if let Some(ValueOrContainer::Container(Container::List(l))) = before_t.get("messages") {
            for i in 0..l.len() {
                if let Some(ValueOrContainer::Container(Container::Map(m))) = l.get(i) {
                    before_ids.insert(m.id());
                }
            }
        }
        if let Some(ValueOrContainer::Container(Container::List(after_list))) =
            after_t.get("messages")
        {
            let mut after_ids = HashSet::new();
            for i in 0..after_list.len() {
                if let Some(ValueOrContainer::Container(Container::Map(m))) = after_list.get(i) {
                    after_ids.insert(m.id());
                    if !before_ids.contains(&m.id()) && !is_valid_message(&m, user_id) {
                        post_ok = false;
                        return;
                    }
                } else {
                    post_ok = false;
                    return;
                }
            }
            // No existing message may be deleted.
            if !before_ids.is_subset(&after_ids) {
                post_ok = false;
            }
        }
    });
    if !post_ok {
        return Err(SyncError::Forbidden);
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use loro::{ExportMode, LoroList};

    use super::*;

    fn mark_val(id: &str, author: &str, time: i64) -> String {
        serde_json::json!({ "id": id, "author": author, "time": time }).to_string()
    }

    fn base_doc() -> (LoroDoc, String) {
        let doc = LoroDoc::new();
        configure_text_styles(&doc);
        doc.set_peer_id(1).unwrap();
        let files = doc.get_map("files");
        let entry = files.insert_container("f1", LoroMap::new()).unwrap();
        entry.insert("path", "main.typ").unwrap();
        let text = entry.insert_container("text", LoroText::new()).unwrap();
        text.insert(0, "Hello world!").unwrap();
        doc.commit();
        (doc, "f1".into())
    }

    fn fork_for_peer(doc: &LoroDoc, peer: u64) -> LoroDoc {
        let forked = doc.fork();
        configure_text_styles(&forked);
        forked.set_peer_id(peer).unwrap();
        forked
    }

    fn file_text(doc: &LoroDoc, file_id: &str) -> LoroText {
        existing_file_text(doc, file_id).unwrap()
    }

    fn export_diff(forked: &LoroDoc, base: &LoroDoc) -> Vec<u8> {
        forked.commit();
        forked
            .export(ExportMode::updates(&base.oplog_vv()))
            .unwrap()
    }

    #[test]
    fn commenter_may_suggest_insert_and_delete_own_insert() {
        let (doc, fid) = base_doc();
        let c = fork_for_peer(&doc, 2);
        let t = file_text(&c, &fid);
        t.insert(5, " brave").unwrap();
        t.mark(5..11, INSERTED, mark_val("s1", "u_comm", 100))
            .unwrap();
        let u1 = export_diff(&c, &doc);
        assert!(check_commenter_update(&doc, &u1, "u_comm").is_ok());

        // Apply u1 to doc, then commenter deletes part of their own `ins`.
        doc.import(&u1).unwrap();
        let c2 = fork_for_peer(&doc, 3);
        let t2 = file_text(&c2, &fid);
        t2.delete(6, 5).unwrap(); // deletes "brave" inside own ins
        let u2 = export_diff(&c2, &doc);
        assert!(check_commenter_update(&doc, &u2, "u_comm").is_ok());
    }

    #[test]
    fn commenter_may_mark_del_and_undo_own_del() {
        let (doc, fid) = base_doc();
        let c = fork_for_peer(&doc, 2);
        let t = file_text(&c, &fid);
        t.mark(6..11, DELETED, mark_val("d1", "u_comm", 100))
            .unwrap();
        let u1 = export_diff(&c, &doc);
        assert!(check_commenter_update(&doc, &u1, "u_comm").is_ok());

        // Undo own del mark is allowed.
        doc.import(&u1).unwrap();
        let c2 = fork_for_peer(&doc, 3);
        let t2 = file_text(&c2, &fid);
        t2.unmark(6..11, DELETED).unwrap();
        let u2 = export_diff(&c2, &doc);
        assert!(check_commenter_update(&doc, &u2, "u_comm").is_ok());
    }

    #[test]
    fn commenter_cannot_insert_plain_text_or_forge_author() {
        let (doc, fid) = base_doc();

        // Plain insert without `ins` mark.
        let c1 = fork_for_peer(&doc, 2);
        file_text(&c1, &fid).insert(0, "hack").unwrap();
        let u1 = export_diff(&c1, &doc);
        assert!(matches!(
            check_commenter_update(&doc, &u1, "u_comm"),
            Err(SyncError::Forbidden)
        ));

        // Forged author in `ins` mark.
        let c2 = fork_for_peer(&doc, 3);
        let t2 = file_text(&c2, &fid);
        t2.insert(0, "hack").unwrap();
        t2.mark(0..4, INSERTED, mark_val("s1", "u_owner", 100))
            .unwrap();
        let u2 = export_diff(&c2, &doc);
        assert!(matches!(
            check_commenter_update(&doc, &u2, "u_comm"),
            Err(SyncError::Forbidden)
        ));

        // Forged author in `del` mark.
        let c3 = fork_for_peer(&doc, 4);
        let t3 = file_text(&c3, &fid);
        t3.mark(0..5, DELETED, mark_val("d1", "u_owner", 100))
            .unwrap();
        let u3 = export_diff(&c3, &doc);
        assert!(matches!(
            check_commenter_update(&doc, &u3, "u_comm"),
            Err(SyncError::Forbidden)
        ));
    }

    #[test]
    fn commenter_cannot_delete_plain_text_or_others_ins_or_strip_marks() {
        let (doc, fid) = base_doc();
        // Add an `ins` mark by u_other and a `del` mark by u_other.
        {
            let t = file_text(&doc, &fid);
            t.insert(0, "New ").unwrap();
            t.mark(0..4, INSERTED, mark_val("s_other", "u_other", 100))
                .unwrap();
            t.mark(4..9, DELETED, mark_val("d_other", "u_other", 100))
                .unwrap();
            doc.commit();
        }

        // Delete plain text ("world").
        let c1 = fork_for_peer(&doc, 2);
        file_text(&c1, &fid).delete(10, 5).unwrap();
        assert!(matches!(
            check_commenter_update(&doc, &export_diff(&c1, &doc), "u_comm"),
            Err(SyncError::Forbidden)
        ));

        // Delete another user's `ins` text.
        let c2 = fork_for_peer(&doc, 3);
        file_text(&c2, &fid).delete(0, 4).unwrap();
        assert!(matches!(
            check_commenter_update(&doc, &export_diff(&c2, &doc), "u_comm"),
            Err(SyncError::Forbidden)
        ));

        // Strip `ins` mark (accepting insertion).
        let c3 = fork_for_peer(&doc, 4);
        file_text(&c3, &fid).unmark(0..4, INSERTED).unwrap();
        assert!(matches!(
            check_commenter_update(&doc, &export_diff(&c3, &doc), "u_comm"),
            Err(SyncError::Forbidden)
        ));

        // Strip another user's `del` mark (rejecting deletion).
        let c4 = fork_for_peer(&doc, 5);
        file_text(&c4, &fid).unmark(4..9, DELETED).unwrap();
        assert!(matches!(
            check_commenter_update(&doc, &export_diff(&c4, &doc), "u_comm"),
            Err(SyncError::Forbidden)
        ));

        // Slap own `ins` mark onto existing plain text.
        let c5 = fork_for_peer(&doc, 6);
        file_text(&c5, &fid)
            .mark(10..15, INSERTED, mark_val("s_fake", "u_comm", 100))
            .unwrap();
        assert!(matches!(
            check_commenter_update(&doc, &export_diff(&c5, &doc), "u_comm"),
            Err(SyncError::Forbidden)
        ));
    }

    #[test]
    fn commenter_cannot_modify_files_tree_or_other_roots() {
        let (doc, _) = base_doc();

        // Adding a new file.
        let c1 = fork_for_peer(&doc, 2);
        let entry = c1
            .get_map("files")
            .insert_container("f2", LoroMap::new())
            .unwrap();
        entry.insert("path", "evil.typ").unwrap();
        assert!(matches!(
            check_commenter_update(&doc, &export_diff(&c1, &doc), "u_comm"),
            Err(SyncError::Forbidden)
        ));

        // Renaming an existing file.
        let c2 = fork_for_peer(&doc, 3);
        let ValueOrContainer::Container(Container::Map(f1)) =
            c2.get_map("files").get("f1").unwrap()
        else {
            panic!("missing f1");
        };
        f1.insert("path", "renamed.typ").unwrap();
        assert!(matches!(
            check_commenter_update(&doc, &export_diff(&c2, &doc), "u_comm"),
            Err(SyncError::Forbidden)
        ));

        // Modifying settings.
        let c3 = fork_for_peer(&doc, 4);
        c3.get_map("settings")
            .insert("entrypoint", "x.typ")
            .unwrap();
        assert!(matches!(
            check_commenter_update(&doc, &export_diff(&c3, &doc), "u_comm"),
            Err(SyncError::Forbidden)
        ));
    }

    #[test]
    fn commenter_thread_permissions() {
        let (doc, fid) = base_doc();

        // Create own thread -> allowed.
        let c1 = fork_for_peer(&doc, 2);
        let t = c1
            .get_map("threads")
            .insert_container("t1", LoroMap::new())
            .unwrap();
        t.insert("file", fid.as_str()).unwrap();
        t.insert("start", vec![1u8, 2]).unwrap();
        t.insert("end", vec![3u8, 4]).unwrap();
        t.insert("quote", "Hello").unwrap();
        t.insert("resolved", false).unwrap();
        let msgs = t.insert_container("messages", LoroList::new()).unwrap();
        let m1 = msgs.insert_container(0, LoroMap::new()).unwrap();
        m1.insert("id", "m1").unwrap();
        m1.insert("author", "u_comm").unwrap();
        m1.insert("time", 100i64).unwrap();
        m1.insert("body", "Nice intro").unwrap();
        m1.insert("edited", false).unwrap();
        let u_create = export_diff(&c1, &doc);
        assert!(check_commenter_update(&doc, &u_create, "u_comm").is_ok());
        doc.import(&u_create).unwrap();

        // Edit own message -> allowed.
        let c2 = fork_for_peer(&doc, 3);
        let ValueOrContainer::Container(Container::Map(t1)) =
            c2.get_map("threads").get("t1").unwrap()
        else {
            panic!();
        };
        let ValueOrContainer::Container(Container::List(ms)) = t1.get("messages").unwrap() else {
            panic!();
        };
        let ValueOrContainer::Container(Container::Map(first)) = ms.get(0).unwrap() else {
            panic!();
        };
        first.insert("body", "Updated intro").unwrap();
        first.insert("edited", true).unwrap();
        let u_edit = export_diff(&c2, &doc);
        assert!(check_commenter_update(&doc, &u_edit, "u_comm").is_ok());

        // Resolve own thread -> allowed.
        let c3 = fork_for_peer(&doc, 4);
        let ValueOrContainer::Container(Container::Map(t1)) =
            c3.get_map("threads").get("t1").unwrap()
        else {
            panic!();
        };
        t1.insert("resolved", true).unwrap();
        let u_resolve = export_diff(&c3, &doc);
        assert!(check_commenter_update(&doc, &u_resolve, "u_comm").is_ok());

        // Another commenter cannot edit u_comm's message or resolve u_comm's thread.
        assert!(matches!(
            check_commenter_update(&doc, &u_edit, "u_other"),
            Err(SyncError::Forbidden)
        ));
        assert!(matches!(
            check_commenter_update(&doc, &u_resolve, "u_other"),
            Err(SyncError::Forbidden)
        ));

        // Another commenter CAN reply to u_comm's thread with their own author.
        let c4 = fork_for_peer(&doc, 5);
        let ValueOrContainer::Container(Container::Map(t1)) =
            c4.get_map("threads").get("t1").unwrap()
        else {
            panic!();
        };
        let ValueOrContainer::Container(Container::List(ms)) = t1.get("messages").unwrap() else {
            panic!();
        };
        let m2 = ms.insert_container(1, LoroMap::new()).unwrap();
        m2.insert("id", "m2").unwrap();
        m2.insert("author", "u_other").unwrap();
        m2.insert("time", 200i64).unwrap();
        m2.insert("body", "Agreed!").unwrap();
        m2.insert("edited", false).unwrap();
        let u_reply = export_diff(&c4, &doc);
        assert!(check_commenter_update(&doc, &u_reply, "u_other").is_ok());
        // Forged author reply fails for u_comm.
        assert!(matches!(
            check_commenter_update(&doc, &u_reply, "u_comm"),
            Err(SyncError::Forbidden)
        ));

        // Deleting a thread is forbidden.
        let c5 = fork_for_peer(&doc, 6);
        c5.get_map("threads").delete("t1").unwrap();
        assert!(matches!(
            check_commenter_update(&doc, &export_diff(&c5, &doc), "u_comm"),
            Err(SyncError::Forbidden)
        ));
    }
}
