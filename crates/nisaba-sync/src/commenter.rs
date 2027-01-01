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
    ins: Option<LoroValue>,
    ins_author: Option<String>,
    del: Option<LoroValue>,
    del_author: Option<String>,
}

fn non_null_attr<S: std::hash::BuildHasher>(
    attrs: Option<&HashMap<String, LoroValue, S>>,
    key: &str,
) -> Option<LoroValue> {
    attrs
        .and_then(|a| a.get(key))
        .filter(|v| !matches!(v, LoroValue::Null))
        .cloned()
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
                ins: non_null_attr(attributes.as_ref(), INSERTED),
                ins_author,
                del: non_null_attr(attributes.as_ref(), DELETED),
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
                                // A concurrent insertion landing strictly inside another user's
                                // existing `del` mark inherits that mark in Loro even though `del`
                                // uses `ExpandType::None`. Allow it only when both adjacent
                                // characters in `before` already carry this exact `del` value.
                                let inherited = pos > 0
                                    && all_in_range(&runs, pos - 1, 2, |r| {
                                        r.del.as_ref() == Some(val)
                                    });
                                if !inherited {
                                    return false;
                                }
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
                                } else if all_in_range(&runs, pos, *retain, |r| {
                                    r.del.as_ref() == Some(val)
                                }) {
                                    // A pre-existing `del` mark may be re-emitted unchanged (for
                                    // example when a concurrent `del` mark loses LWW tie-breaking).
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
                            // A mark on text that has an `ins` mark is reported with that `ins`
                            // beside it, unchanged.
                            INSERTED
                                if all_in_range(&runs, pos, *retain, |r| {
                                    r.ins.as_ref() == Some(val)
                                }) => {}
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

fn message_author(msg: &LoroMap) -> Option<String> {
    match msg.get("author") {
        Some(ValueOrContainer::Value(LoroValue::String(author))) => Some(author.to_string()),
        _ => None,
    }
}

fn thread_starter(thread: &LoroMap) -> Option<String> {
    let Some(ValueOrContainer::Container(Container::List(messages))) = thread.get("messages")
    else {
        return None;
    };
    let Some(ValueOrContainer::Container(Container::Map(first))) = messages.get(0) else {
        return None;
    };
    message_author(&first)
}

fn find_message_by_id(thread: &LoroMap, target: &ContainerID) -> Option<LoroMap> {
    let ValueOrContainer::Container(Container::List(messages)) = thread.get("messages")? else {
        return None;
    };
    for i in 0..messages.len() {
        if let Some(ValueOrContainer::Container(Container::Map(m))) = messages.get(i)
            && &m.id() == target
        {
            return Some(m);
        }
    }
    None
}

fn map_primitive_values(map: &LoroMap) -> Option<HashMap<String, LoroValue>> {
    let mut out = HashMap::new();
    let mut ok = true;
    map.for_each(|k, v| {
        if !ok {
            return;
        }
        match v {
            ValueOrContainer::Value(val) => {
                out.insert(k.to_owned(), val);
            }
            ValueOrContainer::Container(_) => {
                ok = false;
            }
        }
    });
    ok.then_some(out)
}

fn own_message_edit_valid(before_msg: &LoroMap, after_msg: &LoroMap) -> bool {
    let (Some(before_kv), Some(after_kv)) = (
        map_primitive_values(before_msg),
        map_primitive_values(after_msg),
    ) else {
        return false;
    };
    for immutable in ["id", "author", "time"] {
        let Some(bv) = before_kv.get(immutable) else {
            return false;
        };
        if after_kv.get(immutable) != Some(bv) {
            return false;
        }
    }
    if !matches!(after_kv.get("body"), Some(LoroValue::String(_))) {
        return false;
    }
    for (k, v) in &after_kv {
        match k.as_str() {
            "id" | "author" | "time" | "body" => {}
            "edited" => {
                if !matches!(v, LoroValue::Bool(_)) {
                    return false;
                }
            }
            _ => return false,
        }
    }
    before_kv.keys().all(|k| after_kv.contains_key(k))
}

fn existing_thread_fields_valid(before_t: &LoroMap, after_t: &LoroMap, user_id: &str) -> bool {
    let is_starter = thread_starter(before_t).as_deref() == Some(user_id);

    // Check thread-level keys: only `resolved` may change, and only by the thread starter.
    let mut before_keys = HashSet::new();
    let mut keys_ok = true;
    before_t.for_each(|k, _| {
        before_keys.insert(k.to_owned());
    });
    after_t.for_each(|k, after_v| {
        if !keys_ok {
            return;
        }
        match k {
            "file" | "start" | "end" | "quote" => {
                let Some(ValueOrContainer::Value(bv)) = before_t.get(k) else {
                    keys_ok = false;
                    return;
                };
                let ValueOrContainer::Value(av) = after_v else {
                    keys_ok = false;
                    return;
                };
                if bv != av {
                    keys_ok = false;
                }
            }
            "resolved" => {
                let ValueOrContainer::Value(av @ LoroValue::Bool(_)) = after_v else {
                    keys_ok = false;
                    return;
                };
                let changed = match before_t.get("resolved") {
                    Some(ValueOrContainer::Value(bv)) => bv != av,
                    _ => true,
                };
                if changed && !is_starter {
                    keys_ok = false;
                }
            }
            "messages" => {
                let Some(ValueOrContainer::Container(Container::List(bl))) = before_t.get(k) else {
                    keys_ok = false;
                    return;
                };
                let ValueOrContainer::Container(Container::List(al)) = after_v else {
                    keys_ok = false;
                    return;
                };
                if bl.id() != al.id() {
                    keys_ok = false;
                }
            }
            _ => {
                if !before_keys.contains(k) {
                    keys_ok = false;
                }
            }
        }
    });
    keys_ok && before_keys.iter().all(|k| after_t.get(k).is_some())
}

fn existing_thread_messages_valid(before_t: &LoroMap, after_t: &LoroMap, user_id: &str) -> bool {
    let mut before_msgs: Vec<(ContainerID, LoroMap)> = Vec::new();
    let mut before_by_id: HashMap<ContainerID, LoroMap> = HashMap::new();
    if let Some(ValueOrContainer::Container(Container::List(l))) = before_t.get("messages") {
        for i in 0..l.len() {
            if let Some(ValueOrContainer::Container(Container::Map(m))) = l.get(i) {
                let id = m.id();
                before_by_id.insert(id.clone(), m.clone());
                before_msgs.push((id, m));
            }
        }
    }

    let Some(ValueOrContainer::Container(Container::List(after_list))) = after_t.get("messages")
    else {
        return before_msgs.is_empty();
    };

    let mut after_msgs: Vec<(ContainerID, LoroMap)> = Vec::with_capacity(after_list.len());
    for i in 0..after_list.len() {
        let Some(ValueOrContainer::Container(Container::Map(m))) = after_list.get(i) else {
            return false;
        };
        after_msgs.push((m.id(), m));
    }

    // Existing thread starter message at index 0 cannot be displaced.
    if let Some((first_before_id, _)) = before_msgs.first()
        && after_msgs.first().map(|(id, _)| id) != Some(first_before_id)
    {
        return false;
    }

    // All existing messages must remain present in the exact same relative order.
    let mut bi = 0usize;
    for (after_id, after_m) in &after_msgs {
        if bi < before_msgs.len() && &before_msgs[bi].0 == after_id {
            bi += 1;
        }
        if let Some(before_m) = before_by_id.get(after_id) {
            if message_author(before_m).as_deref() == Some(user_id) {
                if !own_message_edit_valid(before_m, after_m) {
                    return false;
                }
            } else if map_primitive_values(before_m) != map_primitive_values(after_m) {
                return false;
            }
        } else if !is_valid_message(after_m, user_id) {
            return false;
        }
    }
    bi == before_msgs.len()
}

fn existing_thread_post_state_valid(before_t: &LoroMap, after_t: &LoroMap, user_id: &str) -> bool {
    existing_thread_fields_valid(before_t, after_t, user_id)
        && existing_thread_messages_valid(before_t, after_t, user_id)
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
                    } else if let Some(before_thread) = existing_thread_map(&before_snap, thread_id)
                    {
                        let Diff::Map(map_delta) = &diff.diff else {
                            *ok = false;
                            return;
                        };
                        let is_starter = thread_starter(&before_thread).as_deref() == Some(user_id);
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
                // `threads/<thread_id>/messages`: may only insert own messages after the starter.
                [
                    (ContainerID::Root { name, .. }, Index::Key(_)),
                    (_, Index::Key(thread_id)),
                    (_, Index::Key(field)),
                ] if name.as_str() == "threads" && field.as_str() == "messages" => {
                    if created_threads.contains(thread_id.as_str()) {
                        true
                    } else if let Some(before_thread) = existing_thread_map(&before_snap, thread_id)
                    {
                        let Diff::List(items) = &diff.diff else {
                            *ok = false;
                            return;
                        };
                        let before_len = match before_thread.get("messages") {
                            Some(ValueOrContainer::Container(Container::List(l))) => l.len(),
                            _ => 0,
                        };
                        let mut pos = 0usize;
                        let mut list_ok = true;
                        for item in items {
                            match item {
                                ListDiffItem::Retain { retain } => {
                                    pos += *retain;
                                }
                                ListDiffItem::Insert { insert, .. } => {
                                    if before_len > 0 && pos == 0 {
                                        list_ok = false;
                                        break;
                                    }
                                    if !insert.iter().all(|v| {
                                        matches!(
                                            v,
                                            ValueOrContainer::Container(Container::Map(m))
                                                if is_valid_message(m, user_id)
                                        )
                                    }) {
                                        list_ok = false;
                                        break;
                                    }
                                    pos += insert.len();
                                }
                                ListDiffItem::Delete { .. } => {
                                    list_ok = false;
                                    break;
                                }
                            }
                        }
                        list_ok
                    } else {
                        false
                    }
                }
                // `threads/<thread_id>/messages/<idx>`: may only edit own message's `body`/`edited`.
                [
                    (ContainerID::Root { name, .. }, Index::Key(_)),
                    (_, Index::Key(thread_id)),
                    (_, Index::Key(field)),
                    (_, Index::Seq(_)),
                ] if name.as_str() == "threads" && field.as_str() == "messages" => {
                    if created_threads.contains(thread_id.as_str()) {
                        true
                    } else if let Some(before_thread) = existing_thread_map(&before_snap, thread_id)
                    {
                        let Diff::Map(map_delta) = &diff.diff else {
                            *ok = false;
                            return;
                        };
                        // Match by immutable ContainerID rather than positional index so
                        // inserting earlier in the list can never misattribute ownership.
                        if let Some(before_msg) = find_message_by_id(&before_thread, diff.target) {
                            let is_author = message_author(&before_msg).as_deref() == Some(user_id);
                            is_author
                                && map_delta.updated.iter().all(|(k, v)| match k.as_ref() {
                                    "body" => {
                                        matches!(
                                            v,
                                            Some(ValueOrContainer::Value(LoroValue::String(_)))
                                        )
                                    }
                                    "edited" => {
                                        matches!(
                                            v,
                                            Some(ValueOrContainer::Value(LoroValue::Bool(_)))
                                        )
                                    }
                                    _ => false,
                                })
                        } else {
                            // Newly inserted message container in this update; its full contents
                            // are verified by the post-state invariant check below.
                            true
                        }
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

    let status = after.import(update)?;
    // Reject any update with causally-incomplete/pending ops so unvalidated
    // operations can never sit in the room's pending queue and materialize later.
    if status.pending.as_ref().is_some_and(|p| !p.is_empty()) {
        return Err(SyncError::Forbidden);
    }

    // Also verify post-state of any newly created threads and all messages in existing threads
    // that were modified, ensuring no newly-inserted message slipped through without valid author.
    let ok = *allowed
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if !ok {
        return Err(SyncError::Forbidden);
    }

    // Final invariant check on all threads:
    // - No existing thread may be deleted.
    // - Every newly created thread must satisfy `is_valid_new_thread`.
    // - Every existing thread must preserve all immutable fields, keep the starter at index 0,
    //   preserve existing message order without deletions, leave others' messages untouched,
    //   only edit `body`/`edited` on own messages, and only add valid own messages.
    let before_threads = before.get_map("threads");
    let after_threads = after.get_map("threads");
    let mut post_ok = true;
    before_threads.for_each(|tid, _| {
        if !post_ok {
            return;
        }
        if after_threads.get(tid).is_none() {
            post_ok = false;
        }
    });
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
        if !existing_thread_post_state_valid(&before_t, &after_t, user_id) {
            post_ok = false;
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
    fn commenter_may_strike_others_ins_but_not_change_it() {
        let (doc, fid) = base_doc();
        let t = file_text(&doc, &fid);
        t.insert(0, "New ").unwrap();
        t.mark(0..4, INSERTED, mark_val("s_other", "u_other", 100))
            .unwrap();
        doc.commit();

        let strike = |peer, ins: Option<String>| {
            let c = fork_for_peer(&doc, peer);
            let t = file_text(&c, &fid);
            t.mark(0..4, DELETED, mark_val("d1", "u_comm", 100))
                .unwrap();
            if let Some(ins) = ins {
                t.mark(0..4, INSERTED, ins).unwrap();
            }
            check_commenter_update(&doc, &export_diff(&c, &doc), "u_comm")
        };
        assert!(strike(2, None).is_ok());
        for forged in [
            mark_val("s_other", "u_other", 101),
            mark_val("s_other", "u_comm", 100),
        ] {
            assert!(matches!(strike(3, Some(forged)), Err(SyncError::Forbidden)));
        }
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

    #[test]
    fn commenter_dependency_delayed_update_rejected_and_room_unchanged() {
        let (doc, fid) = base_doc();
        let before_vv = doc.oplog_vv();
        let before_text = file_text(&doc, &fid).to_string();

        // Commenter makes two sequential commits on peer 2:
        // commit 1: benign suggestion (NOT sent to room)
        // commit 2: forbidden plain-text deletion depending on commit 1 (sent alone)
        let c = fork_for_peer(&doc, 2);
        let t = file_text(&c, &fid);
        t.insert(0, "ok ").unwrap();
        t.mark(0..3, INSERTED, mark_val("s1", "u_comm", 100))
            .unwrap();
        c.commit();
        let after_commit1_vv = c.oplog_vv();

        // Second commit deletes plain text ("Hello") — forbidden, and causally depends on commit 1.
        t.delete(3, 5).unwrap();
        c.commit();
        let delayed_only = c.export(ExportMode::updates(&after_commit1_vv)).unwrap();

        // Must be rejected because it has pending (causally incomplete) ops.
        assert!(matches!(
            check_commenter_update(&doc, &delayed_only, "u_comm"),
            Err(SyncError::Forbidden)
        ));
        // Room doc must remain completely untouched.
        assert_eq!(doc.oplog_vv(), before_vv);
        assert_eq!(file_text(&doc, &fid).to_string(), before_text);
    }

    #[test]
    fn commenter_legitimate_concurrent_edit_from_older_frontier_accepted() {
        let (doc, fid) = base_doc();
        // Commenter forks at the older frontier ("Hello world!").
        let commenter = fork_for_peer(&doc, 2);

        // Meanwhile, an editor concurrently edits the room doc.
        {
            let t = file_text(&doc, &fid);
            t.insert(0, "Prefix: ").unwrap();
            doc.commit();
        }
        assert_eq!(file_text(&doc, &fid).to_string(), "Prefix: Hello world!");

        // Commenter suggests an insertion and a deletion based on the older frontier.
        let ct = file_text(&commenter, &fid);
        ct.insert(5, " brave").unwrap();
        ct.mark(5..11, INSERTED, mark_val("s1", "u_comm", 100))
            .unwrap();
        ct.mark(12..17, DELETED, mark_val("d1", "u_comm", 100))
            .unwrap();
        commenter.commit();
        // Export relative to commenter's own base frontier (before commenter's peer 2 ops):
        let base_only = {
            let mut vv = commenter.oplog_vv();
            vv.remove(&2);
            commenter.export(ExportMode::updates(&vv)).unwrap()
        };

        assert!(check_commenter_update(&doc, &base_only, "u_comm").is_ok());
        doc.import(&base_only).unwrap();
        assert_eq!(
            file_text(&doc, &fid).to_string(),
            "Prefix: Hello brave world!"
        );
    }

    fn seed_thread(doc: &LoroDoc, fid: &str, tid: &str, starter: &str) {
        let t = doc
            .get_map("threads")
            .insert_container(tid, LoroMap::new())
            .unwrap();
        t.insert("file", fid).unwrap();
        t.insert("start", vec![1u8, 2]).unwrap();
        t.insert("end", vec![3u8, 4]).unwrap();
        t.insert("quote", "Hello").unwrap();
        t.insert("resolved", false).unwrap();
        let msgs = t.insert_container("messages", LoroList::new()).unwrap();
        let m0 = msgs.insert_container(0, LoroMap::new()).unwrap();
        m0.insert("id", "m0").unwrap();
        m0.insert("author", starter).unwrap();
        m0.insert("time", 100i64).unwrap();
        m0.insert("body", "Original starter message").unwrap();
        m0.insert("edited", false).unwrap();
        doc.commit();
    }

    fn append_msg(doc: &LoroDoc, tid: &str, idx: usize, id: &str, author: &str, body: &str) {
        let ValueOrContainer::Container(Container::Map(t)) =
            doc.get_map("threads").get(tid).unwrap()
        else {
            panic!("missing thread");
        };
        let ValueOrContainer::Container(Container::List(ms)) = t.get("messages").unwrap() else {
            panic!("missing messages");
        };
        let m = ms.insert_container(idx, LoroMap::new()).unwrap();
        m.insert("id", id).unwrap();
        m.insert("author", author).unwrap();
        m.insert("time", 200i64).unwrap();
        m.insert("body", body).unwrap();
        m.insert("edited", false).unwrap();
    }

    #[test]
    fn commenter_cannot_insert_at_index_zero_or_shift_indices_to_edit_others_message() {
        let (doc, fid) = base_doc();
        seed_thread(&doc, &fid, "t1", "u_other");

        // 1. Inserting a message at index 0 alone must be rejected (would hijack thread starter).
        let c1 = fork_for_peer(&doc, 2);
        append_msg(&c1, "t1", 0, "m_hijack", "u_comm", "I am starter now");
        assert!(matches!(
            check_commenter_update(&doc, &export_diff(&c1, &doc), "u_comm"),
            Err(SyncError::Forbidden)
        ));

        // 2. Inserting at index 0 AND editing u_other's shifted message at index 1 must be rejected.
        let c2 = fork_for_peer(&doc, 3);
        append_msg(&c2, "t1", 0, "m_shift", "u_comm", "Shift");
        {
            let ValueOrContainer::Container(Container::Map(t)) =
                c2.get_map("threads").get("t1").unwrap()
            else {
                panic!();
            };
            let ValueOrContainer::Container(Container::List(ms)) = t.get("messages").unwrap()
            else {
                panic!();
            };
            // After inserting at 0, u_other's message is now at index 1.
            let ValueOrContainer::Container(Container::Map(victim)) = ms.get(1).unwrap() else {
                panic!();
            };
            victim.insert("body", "Hacked!").unwrap();
        }
        assert!(matches!(
            check_commenter_update(&doc, &export_diff(&c2, &doc), "u_comm"),
            Err(SyncError::Forbidden)
        ));

        // 3. Even when u_comm already owns index 1, inserting at index 0 so victim shifts to
        //    index 1 (where u_comm used to sit in `before`) and editing victim must be rejected.
        append_msg(&doc, "t1", 1, "m1", "u_comm", "Legit reply");
        doc.commit();
        let c3 = fork_for_peer(&doc, 4);
        append_msg(&c3, "t1", 0, "m_shift2", "u_comm", "Shift again");
        {
            let ValueOrContainer::Container(Container::Map(t)) =
                c3.get_map("threads").get("t1").unwrap()
            else {
                panic!();
            };
            let ValueOrContainer::Container(Container::List(ms)) = t.get("messages").unwrap()
            else {
                panic!();
            };
            let ValueOrContainer::Container(Container::Map(victim)) = ms.get(1).unwrap() else {
                panic!();
            };
            victim.insert("body", "Shifted onto own index!").unwrap();
        }
        assert!(matches!(
            check_commenter_update(&doc, &export_diff(&c3, &doc), "u_comm"),
            Err(SyncError::Forbidden)
        ));

        // 4. Appending a valid message AND smuggling a forbidden settings edit in the same update
        //    must be rejected (no early-return bypass in subscribe_root).
        let c4 = fork_for_peer(&doc, 5);
        append_msg(&c4, "t1", 2, "m_legit", "u_comm", "Innocent reply");
        c4.get_map("settings")
            .insert("entrypoint", "evil.typ")
            .unwrap();
        assert!(matches!(
            check_commenter_update(&doc, &export_diff(&c4, &doc), "u_comm"),
            Err(SyncError::Forbidden)
        ));
    }

    #[test]
    fn commenter_concurrent_replies_from_two_commenters_accepted() {
        let (doc, fid) = base_doc();
        seed_thread(&doc, &fid, "t1", "u_owner");

        // Two commenters fork from the same base state with different peer IDs (2 and 100)
        // so one concurrent reply lands before the other in Loro's list CRDT.
        let ca = fork_for_peer(&doc, 100);
        let cb = fork_for_peer(&doc, 2);

        append_msg(&ca, "t1", 1, "m_a", "u_alice", "Reply from Alice");
        let ua = export_diff(&ca, &doc);

        append_msg(&cb, "t1", 1, "m_b", "u_bob", "Reply from Bob");
        let ub = export_diff(&cb, &doc);

        // Apply Alice first, then Bob (whose reply merges between m0 and m_a or after m_a).
        assert!(check_commenter_update(&doc, &ua, "u_alice").is_ok());
        doc.import(&ua).unwrap();
        assert!(check_commenter_update(&doc, &ub, "u_bob").is_ok());
        doc.import(&ub).unwrap();

        // Also test the reverse arrival order on a fresh doc.
        let (doc2, fid2) = base_doc();
        seed_thread(&doc2, &fid2, "t1", "u_owner");
        let ca2 = fork_for_peer(&doc2, 100);
        let cb2 = fork_for_peer(&doc2, 2);
        append_msg(&ca2, "t1", 1, "m_a", "u_alice", "Reply from Alice");
        let ua2 = export_diff(&ca2, &doc2);
        append_msg(&cb2, "t1", 1, "m_b", "u_bob", "Reply from Bob");
        let ub2 = export_diff(&cb2, &doc2);

        assert!(check_commenter_update(&doc2, &ub2, "u_bob").is_ok());
        doc2.import(&ub2).unwrap();
        assert!(check_commenter_update(&doc2, &ua2, "u_alice").is_ok());
        doc2.import(&ua2).unwrap();
    }

    #[test]
    fn commenter_typing_inside_others_del_mark_and_around_astral_emoji() {
        let (doc, fid) = base_doc();
        {
            let t = file_text(&doc, &fid);
            t.insert(0, "🦀 ").unwrap();
            // "🦀 Hello world!" -> mark "world" (unicode 8..13) as del by u_other
            t.mark(8..13, DELETED, mark_val("d_other", "u_other", 100))
                .unwrap();
            doc.commit();
        }

        // Commenter types "NEW" strictly inside u_other's `del` mark (at unicode 10: "wo|rld"),
        // unmarking `del` on ONLY the newly inserted text and marking it `ins`.
        let c = fork_for_peer(&doc, 2);
        let ct = file_text(&c, &fid);
        ct.insert(10, "NEW").unwrap();
        ct.unmark(10..13, DELETED).unwrap();
        ct.mark(10..13, INSERTED, mark_val("s1", "u_comm", 200))
            .unwrap();
        let u = export_diff(&c, &doc);
        assert!(check_commenter_update(&doc, &u, "u_comm").is_ok());
    }

    #[test]
    fn concurrent_same_offset_suggestions_and_editor_inserts_do_not_interleave_or_bleed_marks() {
        for (peer_a, peer_b) in [(2u64, 10u64), (10u64, 2u64)] {
            // 1. Two commenters concurrently suggest insertions at the exact same offset.
            let (base, fid) = base_doc();
            let a = fork_for_peer(&base, peer_a);
            let ta = file_text(&a, &fid);
            ta.insert(5, " alpha").unwrap();
            ta.mark(5..11, INSERTED, mark_val("sA", "u_alice", 100))
                .unwrap();
            let ua = export_diff(&a, &base);

            let b = fork_for_peer(&base, peer_b);
            let tb = file_text(&b, &fid);
            tb.insert(5, " beta").unwrap();
            tb.mark(5..10, INSERTED, mark_val("sB", "u_bob", 100))
                .unwrap();
            let ub = export_diff(&b, &base);

            let room = base.fork();
            configure_text_styles(&room);
            assert!(check_commenter_update(&room, &ua, "u_alice").is_ok());
            room.import(&ua).unwrap();
            assert!(check_commenter_update(&room, &ub, "u_bob").is_ok());
            room.import(&ub).unwrap();

            let merged = file_text(&room, &fid).to_string();
            assert!(
                merged == "Hello alpha beta world!" || merged == "Hello beta alpha world!",
                "expected non-interleaved suggestions, got {merged:?}"
            );
            // Each author's inserted run keeps its own `ins` mark without bleeding into the other.
            let deltas = file_text(&room, &fid).to_delta();
            for (piece, expected_author) in [(" alpha", "u_alice"), (" beta", "u_bob")] {
                let d = deltas
                    .iter()
                    .find(|d| matches!(d, TextDelta::Insert { insert, .. } if insert == piece))
                    .expect("contiguous run for suggestion");
                let TextDelta::Insert { attributes, .. } = d else {
                    unreachable!();
                };
                assert_eq!(
                    mark_author_fx(attributes.as_ref(), INSERTED).as_deref(),
                    Some(expected_author)
                );
            }

            // 2. Editor direct insert and commenter suggestion concurrently at the exact same offset.
            let (base2, fid2) = base_doc();
            let ed = fork_for_peer(&base2, peer_a);
            file_text(&ed, &fid2).insert(5, " direct").unwrap();
            let u_ed = export_diff(&ed, &base2);

            let comm = fork_for_peer(&base2, peer_b);
            let tc = file_text(&comm, &fid2);
            tc.insert(5, " suggested").unwrap();
            tc.mark(5..15, INSERTED, mark_val("sC", "u_comm", 100))
                .unwrap();
            let u_comm = export_diff(&comm, &base2);

            let room2 = base2.fork();
            configure_text_styles(&room2);
            room2.import(&u_ed).unwrap();
            assert!(check_commenter_update(&room2, &u_comm, "u_comm").is_ok());
            room2.import(&u_comm).unwrap();

            let merged2 = file_text(&room2, &fid2).to_string();
            assert!(
                merged2 == "Hello direct suggested world!"
                    || merged2 == "Hello suggested direct world!",
                "expected non-interleaved edit+suggestion, got {merged2:?}"
            );
            // The editor's direct text must stay plain (never inherit the concurrent `ins` mark).
            let direct_has_ins = file_text(&room2, &fid2).to_delta().iter().any(|d| {
                matches!(
                    d,
                    TextDelta::Insert { insert, attributes }
                        if insert.contains("direct")
                            && mark_author_fx(attributes.as_ref(), INSERTED).is_some()
                )
            });
            assert!(
                !direct_has_ins,
                "editor insert inherited concurrent ins mark"
            );
        }
    }

    #[test]
    fn commenter_concurrent_insert_inside_others_del_mark_accepted_but_forging_del_rejected() {
        for (peer_a, peer_b) in [(2u64, 10u64), (10u64, 2u64)] {
            let (base, fid) = base_doc();

            // User A marks "world" (6..11) as `del`.
            let a = fork_for_peer(&base, peer_a);
            file_text(&a, &fid)
                .mark(6..11, DELETED, mark_val("dA", "u_alice", 100))
                .unwrap();
            let ua = export_diff(&a, &base);

            // Concurrently (before seeing A's `del`), commenter B suggests inserting "NEW" at 8 ("wo|rld").
            let b = fork_for_peer(&base, peer_b);
            let tb = file_text(&b, &fid);
            tb.insert(8, "NEW").unwrap();
            tb.mark(8..11, INSERTED, mark_val("sB", "u_bob", 100))
                .unwrap();
            let ub = export_diff(&b, &base);

            let room = base.fork();
            configure_text_styles(&room);
            room.import(&ua).unwrap();
            assert!(
                check_commenter_update(&room, &ub, "u_bob").is_ok(),
                "legitimate concurrent insert inside del must not be rejected (peers {peer_a}/{peer_b})"
            );
            room.import(&ub).unwrap();
            assert_eq!(file_text(&room, &fid).to_string(), "Hello woNEWrld!");
        }

        // Security check: forging a `del` mark on newly inserted text at the boundary of `del`,
        // outside `del`, or with a mismatched `del` payload inside `del` must still be rejected.
        let (doc, fid) = base_doc();
        file_text(&doc, &fid)
            .mark(6..11, DELETED, mark_val("dA", "u_alice", 100))
            .unwrap();
        doc.commit();

        // At start boundary of `del` (offset 6): forging dA is forbidden.
        let c1 = fork_for_peer(&doc, 3);
        let t1 = file_text(&c1, &fid);
        t1.insert(6, "X").unwrap();
        t1.mark(6..7, INSERTED, mark_val("s1", "u_bob", 200))
            .unwrap();
        t1.mark(6..7, DELETED, mark_val("dA", "u_alice", 100))
            .unwrap();
        assert!(matches!(
            check_commenter_update(&doc, &export_diff(&c1, &doc), "u_bob"),
            Err(SyncError::Forbidden)
        ));

        // Inside `del` (offset 8): forging a different `del` payload is forbidden.
        let c2 = fork_for_peer(&doc, 4);
        let t2 = file_text(&c2, &fid);
        t2.insert(8, "X").unwrap();
        t2.mark(8..9, INSERTED, mark_val("s2", "u_bob", 200))
            .unwrap();
        t2.mark(8..9, DELETED, mark_val("dFake", "u_alice", 999))
            .unwrap();
        assert!(matches!(
            check_commenter_update(&doc, &export_diff(&c2, &doc), "u_bob"),
            Err(SyncError::Forbidden)
        ));
    }

    #[test]
    fn commenter_concurrent_del_losing_lww_accepted_while_overwriting_others_del_rejected() {
        let (base, fid) = base_doc();

        // Alice (higher peer 10) marks "world" (6..11) as `del`.
        let a = fork_for_peer(&base, 10);
        file_text(&a, &fid)
            .mark(6..11, DELETED, mark_val("dA", "u_alice", 100))
            .unwrap();
        let ua = export_diff(&a, &base);

        // Concurrently, Bob (lower peer 2) marks "Hello world" (0..11) as `del`.
        // On "world", Alice's `del` wins LWW and Loro re-emits Alice's unchanged `del` mark.
        let b = fork_for_peer(&base, 2);
        file_text(&b, &fid)
            .mark(0..11, DELETED, mark_val("dB", "u_bob", 100))
            .unwrap();
        let ub = export_diff(&b, &base);

        let room = base.fork();
        configure_text_styles(&room);
        room.import(&ua).unwrap();
        assert!(
            check_commenter_update(&room, &ub, "u_bob").is_ok(),
            "concurrent del that loses LWW must not be falsely rejected"
        );
        room.import(&ub).unwrap();

        // Alice's `del` on "world" stayed intact, while Bob's `del` applied to "Hello ".
        let runs = before_runs(&file_text(&room, &fid));
        assert_eq!(runs[0].del_author.as_deref(), Some("u_bob"));
        assert_eq!(runs[1].del_author.as_deref(), Some("u_alice"));

        // Overwriting Alice's existing `del` directly (non-concurrent or winning LWW) remains forbidden.
        let c = fork_for_peer(&room, 20);
        file_text(&c, &fid)
            .mark(6..11, DELETED, mark_val("dC", "u_bob", 200))
            .unwrap();
        assert!(matches!(
            check_commenter_update(&room, &export_diff(&c, &room), "u_bob"),
            Err(SyncError::Forbidden)
        ));
    }

    #[test]
    fn commenter_cannot_mutate_references_map() {
        let (doc, _fid) = base_doc();
        let existing_item = r#"{"id":"r1","type":"article-journal","citation-key":"adeyemi2019moths","title":"Moths"}"#;
        doc.get_map("references")
            .insert("ref1", existing_item)
            .unwrap();
        doc.commit();

        // 1. Inserting a new reference is forbidden.
        let c1 = fork_for_peer(&doc, 2);
        c1.get_map("references")
            .insert("ref2", r#"{"id":"r2","type":"book","title":"Other"}"#)
            .unwrap();
        assert!(matches!(
            check_commenter_update(&doc, &export_diff(&c1, &doc), "u_comm"),
            Err(SyncError::Forbidden)
        ));

        // 2. Updating an existing reference is forbidden.
        let c2 = fork_for_peer(&doc, 3);
        c2.get_map("references")
            .insert(
                "ref1",
                r#"{"id":"r1","type":"article-journal","title":"Changed"}"#,
            )
            .unwrap();
        assert!(matches!(
            check_commenter_update(&doc, &export_diff(&c2, &doc), "u_comm"),
            Err(SyncError::Forbidden)
        ));

        // 3. Deleting an existing reference is forbidden.
        let c3 = fork_for_peer(&doc, 4);
        c3.get_map("references").delete("ref1").unwrap();
        assert!(matches!(
            check_commenter_update(&doc, &export_diff(&c3, &doc), "u_comm"),
            Err(SyncError::Forbidden)
        ));
    }
}
