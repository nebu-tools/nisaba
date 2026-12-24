//! Reading and changing a project's text the way a person in the editor does:
//! edits, tracked changes, comment threads, and what people have highlighted.
//!
//! The web client has the same operations in `web/src/sync/review.ts` and
//! `web/src/editor/binding.ts`; both write the same marks and maps, and
//! `nisaba_sync::check_commenter_update` judges both alike.
//!
//! Callers name places by quoting text, never by offset. A quote is looked up
//! in [`View::Applied`], the text as it reads with every suggestion accepted,
//! so someone who suggests a change reads their own change back. Line numbers
//! count in that view too.

use std::collections::{BTreeMap, HashMap};

use loro::awareness::EphemeralStore;
use loro::cursor::{Cursor, PosType, Side};
use loro::{
    Container, LoroDoc, LoroList, LoroMap, LoroText, LoroValue, TextDelta, ValueOrContainer,
};
use serde::{Deserialize, Serialize};

use crate::api::View;
use crate::project::{
    DELETED, FILES, INSERTED, ProjectedText, THREADS, check_path, project_text_in_view,
};

/// Why a change was not made, in words for whoever asked for it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refused(pub String);

impl From<loro::LoroError> for Refused {
    fn from(e: loro::LoroError) -> Self {
        Self(e.to_string())
    }
}

type Outcome<T> = Result<T, Refused>;

fn refuse<T>(why: impl Into<String>) -> Outcome<T> {
    Err(Refused(why.into()))
}

/// Who makes a change, and when (milliseconds since 1970).
#[derive(Debug, Clone)]
pub struct Author {
    pub id: String,
    pub now: i64,
}

/// Whether an edit changes the text or proposes the change.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum How {
    Suggest,
    Direct,
}

/// One replacement in a file.
#[derive(Debug, Clone)]
pub struct Edit {
    pub old: String,
    pub new: String,
    /// Replace every match. Otherwise more than one match is refused.
    pub all: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Message {
    pub id: String,
    pub author: String,
    /// Milliseconds since 1970.
    pub time: i64,
    pub body: String,
}

/// A comment thread and the passage it is attached to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Thread {
    pub id: String,
    pub path: Option<String>,
    pub line: Option<usize>,
    /// The passage as it was when the comment was made.
    pub quote: String,
    /// The passage as it reads now, when that differs.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub now_reads: Option<String>,
    /// The passage or its file is gone.
    pub removed: bool,
    pub resolved: bool,
    pub messages: Vec<Message>,
}

/// A tracked change: text to add, text to remove, or both.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Suggestion {
    pub id: String,
    pub path: String,
    pub line: usize,
    pub author: String,
    /// Milliseconds since 1970.
    pub time: i64,
    pub removes: String,
    pub adds: String,
}

/// Where someone's cursor is and what they have highlighted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Highlight {
    pub user: String,
    pub name: String,
    pub path: String,
    pub line: usize,
    /// Empty when nothing is selected.
    pub text: String,
}

// ---- The document ---------------------------------------------------------

fn string(map: &LoroMap, key: &str) -> Option<String> {
    match map.get(key)? {
        ValueOrContainer::Value(LoroValue::String(s)) => Some(s.to_string()),
        _ => None,
    }
}

fn child_map(map: &LoroMap, key: &str) -> Option<LoroMap> {
    match map.get(key)? {
        ValueOrContainer::Container(Container::Map(m)) => Some(m),
        _ => None,
    }
}

/// Every file as `(path, id, entry)`, in the order the file tree gives them.
fn entries(doc: &LoroDoc) -> Vec<(String, String, LoroMap)> {
    let mut out = Vec::new();
    doc.get_map(FILES).for_each(|id, value| {
        if let ValueOrContainer::Container(Container::Map(entry)) = value
            && let Some(path) = string(&entry, "path")
        {
            out.push((path, id.to_owned(), entry));
        }
    });
    out.sort_by(|a, b| (&a.0, &a.1).cmp(&(&b.0, &b.1)));
    out
}

fn text_of(entry: &LoroMap) -> Option<LoroText> {
    match entry.get("text")? {
        ValueOrContainer::Container(Container::Text(t)) => Some(t),
        _ => None,
    }
}

/// A text file with its text as it reads with suggestions applied.
struct Page {
    id: String,
    path: String,
    text: LoroText,
    shown: ProjectedText,
}

impl Page {
    fn new(id: String, path: String, text: LoroText) -> Self {
        let shown = project_text_in_view(&text, View::Applied);
        Self {
            id,
            path,
            text,
            shown,
        }
    }

    fn find(doc: &LoroDoc, path: &str) -> Outcome<Self> {
        let Some((path, id, entry)) = entries(doc).into_iter().find(|(p, ..)| p == path) else {
            return refuse(format!("there is no file at {path}"));
        };
        match text_of(&entry) {
            Some(text) => Ok(Self::new(id, path, text)),
            None => refuse(format!("{path} is not a text file")),
        }
    }

    fn all(doc: &LoroDoc) -> Vec<Self> {
        entries(doc)
            .into_iter()
            .filter_map(|(path, id, entry)| Some(Self::new(id, path, text_of(&entry)?)))
            .collect()
    }

    /// The document range, in characters, of a byte range of the shown text.
    fn locate(&self, from: usize, to: usize) -> Outcome<(usize, usize)> {
        let utf16 = |byte: usize| self.shown.text[..byte].encode_utf16().count();
        let (start, end) = self.shown.to_original_range(utf16(from), utf16(to));
        let at = |pos| {
            self.text
                .convert_pos(pos, PosType::Utf16, PosType::Unicode)
                .ok_or_else(|| Refused("a position is outside the text".into()))
        };
        Ok((at(start)?, at(end)?))
    }

    /// The line of the shown text that document character `pos` is on.
    fn line(&self, pos: usize) -> usize {
        let original = self
            .text
            .convert_pos(pos, PosType::Unicode, PosType::Utf16)
            .unwrap_or(0);
        line_at_utf16(&self.shown.text, self.shown.to_projected_offset(original))
    }

    /// Fits the line breaks of `quoted` to those of the file.
    fn breaks(&self, quoted: &str) -> String {
        if self.shown.text.contains("\r\n") {
            quoted.replace("\r\n", "\n").replace('\n', "\r\n")
        } else {
            quoted.to_owned()
        }
    }
}

/// The line, from 1, that UTF-16 offset `pos` of `text` is on.
#[must_use]
pub fn line_at_utf16(text: &str, pos: usize) -> usize {
    let mut seen = 0;
    1 + text
        .chars()
        .take_while(|c| {
            seen += c.len_utf16();
            seen <= pos
        })
        .filter(|c| *c == '\n')
        .count()
}

fn line_at_byte(text: &str, byte: usize) -> usize {
    1 + text[..byte].matches('\n').count()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Mark {
    /// Shared by the two halves of one replacement.
    #[serde(skip_serializing_if = "Option::is_none")]
    op_id: Option<String>,
    id: String,
    author: String,
    /// The web client reads it as a number; older marks may hold a fraction.
    time: serde_json::Number,
}

fn mark(value: Option<&LoroValue>) -> Option<Mark> {
    let LoroValue::String(raw) = value? else {
        return None;
    };
    serde_json::from_str::<Mark>(raw)
        .ok()
        .filter(|m| !m.id.is_empty() && !m.author.is_empty())
}

fn encode(mark: &Mark) -> Outcome<String> {
    serde_json::to_string(mark).map_err(|e| Refused(e.to_string()))
}

/// A stretch of text with the same marks, in characters.
struct Run {
    start: usize,
    end: usize,
    text: String,
    ins: Option<Mark>,
    del: Option<Mark>,
}

fn runs(text: &LoroText) -> Vec<Run> {
    let mut start = 0;
    let mut out = Vec::new();
    for delta in text.to_delta() {
        let TextDelta::Insert { insert, attributes } = delta else {
            continue;
        };
        let end = start + insert.chars().count();
        let get = |key: &str| mark(attributes.as_ref().and_then(|a| a.get(key)));
        if end > start {
            out.push(Run {
                start,
                end,
                ins: get(INSERTED),
                del: get(DELETED),
                text: insert,
            });
        }
        start = end;
    }
    out
}

fn new_id() -> String {
    format!("{:016x}", rand::random::<u64>())
}

// ---- Editing --------------------------------------------------------------

/// Applies `edits` in order to the file at `path`. Each finds its text after
/// the ones before it. Returns how many places changed.
pub fn edit(
    doc: &LoroDoc,
    path: &str,
    edits: &[Edit],
    how: How,
    author: &Author,
) -> Outcome<usize> {
    let mut changed = 0;
    for (i, edit) in edits.iter().enumerate() {
        let nth = |why: String| Refused(format!("edit {}: {why}. Nothing was changed", i + 1));
        let page = Page::find(doc, path)?;
        let (old, new) = (page.breaks(&edit.old), page.breaks(&edit.new));
        if old == new {
            return Err(nth("the old and the new text are the same".into()));
        }
        let shown = &page.shown.text;
        let found: Vec<usize> = if old.is_empty() {
            if !shown.is_empty() {
                return Err(nth(
                    "quote the text to replace; only an empty file takes text without a quote"
                        .into(),
                ));
            }
            vec![0]
        } else {
            shown.match_indices(&old).map(|(at, _)| at).collect()
        };
        if found.is_empty() {
            return Err(nth(format!(
                "{path} does not hold this text; read the file again, someone may have changed it"
            )));
        }
        if found.len() > 1 && !edit.all {
            let lines: Vec<String> = found
                .iter()
                .take(10)
                .map(|at| line_at_byte(shown, *at).to_string())
                .collect();
            return Err(nth(format!(
                "this text is in {path} {} times (lines {}); quote more of its surroundings or \
                 replace all",
                found.len(),
                lines.join(", ")
            )));
        }
        let (head, tail) = common_ends(&old, &new);
        let insert = &new[head..new.len() - tail];
        // From the last to the first, so the places before stay where they are.
        for at in found.iter().rev() {
            let (from, to) = page.locate(at + head, at + old.len() - tail)?;
            replace(&page.text, from, to, insert, how, author)?;
            changed += 1;
        }
    }
    Ok(changed)
}

/// How many bytes `old` and `new` share at their start and at their end,
/// counted in whole words so a tracked change does not split one.
fn common_ends(old: &str, new: &str) -> (usize, usize) {
    let word = |c: Option<char>| c.is_some_and(char::is_alphanumeric);
    let mut head: usize = old
        .chars()
        .zip(new.chars())
        .take_while(|(a, b)| a == b)
        .map(|(a, _)| a.len_utf8())
        .sum();
    while word(old[..head].chars().next_back())
        && (word(old[head..].chars().next()) || word(new[head..].chars().next()))
    {
        head -= old[..head].chars().next_back().map_or(0, char::len_utf8);
    }
    let (old, new) = (&old[head..], &new[head..]);
    let mut tail: usize = old
        .chars()
        .rev()
        .zip(new.chars().rev())
        .take_while(|(a, b)| a == b)
        .map(|(a, _)| a.len_utf8())
        .sum();
    while word(old[old.len() - tail..].chars().next())
        && (word(old[..old.len() - tail].chars().next_back())
            || word(new[..new.len() - tail].chars().next_back()))
    {
        tail -= old[old.len() - tail..]
            .chars()
            .next()
            .map_or(0, char::len_utf8);
    }
    (head, tail)
}

fn replace(
    text: &LoroText,
    from: usize,
    to: usize,
    insert: &str,
    how: How,
    author: &Author,
) -> Outcome<()> {
    let len = insert.chars().count();
    if how == How::Direct {
        if to > from {
            text.delete(from, to - from)?;
        }
        if len > 0 {
            let marks = surrounding(text, from);
            text.insert(from, insert)?;
            settle(text, from, len, &marks)?;
        }
        return Ok(());
    }
    let fresh = Mark {
        op_id: (to > from && len > 0).then(new_id),
        id: new_id(),
        author: author.id.clone(),
        time: author.now.into(),
    };
    // One's own suggested text goes for good; any other text stays, marked.
    let mut kept = 0;
    let mut revised = None;
    for run in runs(text).into_iter().rev() {
        let (start, end) = (run.start.max(from), run.end.min(to));
        if start >= end {
            continue;
        }
        match run.ins {
            Some(own) if own.author == author.id => {
                text.delete(start, end - start)?;
                revised = Some(own);
            }
            _ => {
                if run.del.is_none() {
                    let removal = Mark {
                        id: new_id(),
                        ..fresh.clone()
                    };
                    text.mark(start..end, DELETED, encode(&removal)?)?;
                }
                kept += end - start;
            }
        }
    }
    if len > 0 {
        let at = from + kept;
        // Rewording one's own suggestion keeps it the same suggestion.
        let own = revised.filter(|_| kept == 0).unwrap_or(fresh);
        text.insert(at, insert)?;
        if runs(text)
            .iter()
            .any(|r| r.del.is_some() && r.start < at + len && r.end > at)
        {
            text.unmark(at..at + len, DELETED)?;
        }
        text.mark(at..at + len, INSERTED, encode(&own)?)?;
    }
    Ok(())
}

/// The ids of the `ins` and `del` marks that run through position `at`.
fn surrounding(text: &LoroText, at: usize) -> [Option<String>; 2] {
    let runs = runs(text);
    let before = runs.iter().find(|r| r.start < at && at <= r.end);
    let after = runs.iter().find(|r| r.start <= at && at < r.end);
    let through = |of: fn(&Run) -> Option<&Mark>| {
        let (a, b) = (of(before?)?, of(after?)?);
        (a.id == b.id).then(|| a.id.clone())
    };
    [through(|r| r.ins.as_ref()), through(|r| r.del.as_ref())]
}

/// Takes from text inserted directly the marks it only touches: written next
/// to a suggestion, it is not part of that suggestion.
fn settle(text: &LoroText, at: usize, len: usize, marks: &[Option<String>; 2]) -> Outcome<()> {
    let inserted = runs(text);
    let inside = inserted.iter().filter(|r| r.start < at + len && r.end > at);
    let stray = |found: Option<&Mark>, through: &Option<String>| {
        found.is_some_and(|m| through.as_ref() != Some(&m.id))
    };
    let (ins, del) = inside.fold((false, false), |(ins, del), run| {
        (
            ins || stray(run.ins.as_ref(), &marks[0]),
            del || stray(run.del.as_ref(), &marks[1]),
        )
    });
    if ins {
        text.unmark(at..at + len, INSERTED)?;
    }
    if del {
        text.unmark(at..at + len, DELETED)?;
    }
    Ok(())
}

// ---- Files ----------------------------------------------------------------

/// Refuses a path that names a file, lies under one, or names a folder.
pub fn free_path(doc: &LoroDoc, path: &str) -> Outcome<()> {
    check_path(path).map_err(Refused)?;
    for (taken, ..) in entries(doc) {
        if taken == path {
            return refuse(format!("a file already exists at {path}"));
        }
        let under = |a: &str, b: &str| a.strip_prefix(b).is_some_and(|rest| rest.starts_with('/'));
        if under(path, &taken) || under(&taken, path) {
            return refuse(format!("{path} and {taken} cannot both exist"));
        }
    }
    Ok(())
}

pub fn create_text(doc: &LoroDoc, path: &str, text: &str) -> Outcome<()> {
    free_path(doc, path)?;
    let entry = doc
        .get_map(FILES)
        .insert_container(&new_id(), LoroMap::new())?;
    entry.insert("path", path)?;
    entry
        .insert_container("text", LoroText::new())?
        .insert(0, text)?;
    Ok(())
}

pub fn create_asset(doc: &LoroDoc, path: &str, hash: &str) -> Outcome<()> {
    free_path(doc, path)?;
    let entry = doc
        .get_map(FILES)
        .insert_container(&new_id(), LoroMap::new())?;
    entry.insert("path", path)?;
    entry.insert("hash", hash)?;
    Ok(())
}

pub fn move_file(doc: &LoroDoc, from: &str, to: &str) -> Outcome<()> {
    let Some((_, _, entry)) = entries(doc).into_iter().find(|(p, ..)| p == from) else {
        return refuse(format!("there is no file at {from}"));
    };
    free_path(doc, to)?;
    entry.insert("path", to)?;
    Ok(())
}

pub fn delete_file(doc: &LoroDoc, path: &str) -> Outcome<()> {
    let Some((_, id, _)) = entries(doc).into_iter().find(|(p, ..)| p == path) else {
        return refuse(format!("there is no file at {path}"));
    };
    doc.get_map(FILES).delete(&id)?;
    Ok(())
}

// ---- Tracked changes ------------------------------------------------------

/// The parts of one suggestion: its runs, first to last.
struct Group {
    page: usize,
    parts: Vec<(Run, Mark, &'static str)>,
}

fn groups(pages: &[Page]) -> Vec<Group> {
    let mut order: Vec<Group> = Vec::new();
    let mut by_key: HashMap<(usize, String, String), usize> = HashMap::new();
    for (page, p) in pages.iter().enumerate() {
        for run in runs(&p.text) {
            for (kind, found) in [(INSERTED, run.ins.clone()), (DELETED, run.del.clone())] {
                let Some(mark) = found else { continue };
                let operation = mark.op_id.clone().unwrap_or_else(|| mark.id.clone());
                let at = *by_key
                    .entry((page, mark.author.clone(), operation))
                    .or_insert_with(|| {
                        order.push(Group {
                            page,
                            parts: Vec::new(),
                        });
                        order.len() - 1
                    });
                let part = Run {
                    start: run.start,
                    end: run.end,
                    text: run.text.clone(),
                    ins: None,
                    del: None,
                };
                order[at].parts.push((part, mark, kind));
            }
        }
    }
    order
}

#[must_use]
pub fn suggestions(doc: &LoroDoc) -> Vec<Suggestion> {
    let pages = Page::all(doc);
    groups(&pages)
        .into_iter()
        .map(|group| {
            let page = &pages[group.page];
            let (first, mark, _) = &group.parts[0];
            let of = |kind| {
                group
                    .parts
                    .iter()
                    .filter(|p| p.2 == kind)
                    .map(|p| p.0.text.as_str())
                    .collect()
            };
            Suggestion {
                id: mark.id.clone(),
                path: page.path.clone(),
                line: page.line(first.start),
                author: mark.author.clone(),
                time: millis(&mark.time),
                removes: of(DELETED),
                adds: of(INSERTED),
            }
        })
        .collect()
}

fn millis(n: &serde_json::Number) -> i64 {
    #[expect(clippy::cast_possible_truncation, reason = "a time in ms fits")]
    n.as_i64()
        .unwrap_or_else(|| n.as_f64().map_or(0, |f| f as i64))
}

/// Accepts or rejects the suggestions with these ids.
pub fn decide(doc: &LoroDoc, ids: &[String], accept: bool) -> Outcome<()> {
    for id in ids {
        // Read again each time: a decision moves what comes after it.
        let pages = Page::all(doc);
        let Some(group) = groups(&pages)
            .into_iter()
            .find(|g| g.parts.iter().any(|(_, m, _)| m.id == *id))
        else {
            return refuse(format!(
                "there is no open suggestion {id}. Nothing was changed"
            ));
        };
        let text = &pages[group.page].text;
        let erase = if accept { DELETED } else { INSERTED };
        for (run, _, kind) in group.parts.iter().filter(|p| p.2 != erase) {
            text.unmark(run.start..run.end, kind)?;
        }
        for (run, ..) in group.parts.iter().rev().filter(|p| p.2 == erase) {
            text.delete(run.start, run.end - run.start)?;
        }
    }
    Ok(())
}

// ---- Comments -------------------------------------------------------------

fn cursor_pos(doc: &LoroDoc, bytes: &[u8]) -> Option<usize> {
    let cursor = Cursor::decode(bytes).ok()?;
    Some(doc.get_cursor_pos(&cursor).ok()?.current.pos)
}

fn number(map: &LoroMap, key: &str) -> i64 {
    match map.get(key) {
        Some(ValueOrContainer::Value(LoroValue::I64(n))) => n,
        #[expect(clippy::cast_possible_truncation, reason = "a time in ms fits")]
        Some(ValueOrContainer::Value(LoroValue::Double(n))) => n as i64,
        _ => 0,
    }
}

fn message_list(thread: &LoroMap) -> Option<LoroList> {
    match thread.get("messages")? {
        ValueOrContainer::Container(Container::List(l)) => Some(l),
        _ => None,
    }
}

fn message_maps(thread: &LoroMap) -> Vec<LoroMap> {
    let Some(list) = message_list(thread) else {
        return Vec::new();
    };
    (0..list.len())
        .filter_map(|i| match list.get(i)? {
            ValueOrContainer::Container(Container::Map(m)) => Some(m),
            _ => None,
        })
        .collect()
}

/// Every comment thread, oldest first.
#[must_use]
pub fn threads(doc: &LoroDoc) -> Vec<Thread> {
    let pages: BTreeMap<String, Page> = Page::all(doc)
        .into_iter()
        .map(|p| (p.id.clone(), p))
        .collect();
    let mut out = Vec::new();
    doc.get_map(THREADS).for_each(|id, value| {
        let ValueOrContainer::Container(Container::Map(thread)) = value else {
            return;
        };
        let page = string(&thread, "file").and_then(|f| pages.get(&f));
        let quote = string(&thread, "quote").unwrap_or_default();
        let end_of = |key| match thread.get(key)? {
            ValueOrContainer::Value(LoroValue::Binary(b)) => cursor_pos(doc, &b),
            _ => None,
        };
        let place = page.and_then(|page| {
            let len = page.text.len_unicode();
            let (a, b) = (end_of("start")?.min(len), end_of("end")?.min(len));
            let (start, end) = (a.min(b), a.max(b));
            // Both ends meet where the passage was once it is deleted.
            (start < end || quote.is_empty()).then_some((page, start, end))
        });
        let now = place.and_then(|(page, start, end)| page.text.slice(start, end).ok());
        out.push(Thread {
            id: id.to_owned(),
            path: page.map(|p| p.path.clone()),
            line: place.map(|(page, start, _)| page.line(start)),
            now_reads: now.filter(|now| *now != quote),
            removed: place.is_none(),
            quote,
            resolved: matches!(
                thread.get("resolved"),
                Some(ValueOrContainer::Value(LoroValue::Bool(true)))
            ),
            messages: message_maps(&thread)
                .iter()
                .map(|m| Message {
                    id: string(m, "id").unwrap_or_default(),
                    author: string(m, "author").unwrap_or_default(),
                    time: number(m, "time"),
                    body: string(m, "body").unwrap_or_default(),
                })
                .collect(),
        });
    });
    let time = |t: &Thread| t.messages.first().map_or(0, |m| m.time);
    out.sort_by(|a, b| (time(a), &a.id).cmp(&(time(b), &b.id)));
    out
}

fn add_message(list: &LoroList, body: &str, author: &Author) -> Outcome<String> {
    if body.trim().is_empty() {
        return refuse("a comment needs some text");
    }
    let id = new_id();
    let message = list.push_container(LoroMap::new())?;
    message.insert("id", id.as_str())?;
    message.insert("author", author.id.as_str())?;
    message.insert("time", author.now)?;
    message.insert("body", body)?;
    message.insert("edited", false)?;
    Ok(id)
}

/// Starts a thread on the passage `quote` of the file at `path`. When the
/// passage is there more than once, `line` picks the match that starts there.
pub fn comment(
    doc: &LoroDoc,
    path: &str,
    quote: &str,
    line: Option<usize>,
    body: &str,
    author: &Author,
) -> Outcome<String> {
    let page = Page::find(doc, path)?;
    let quote = page.breaks(quote);
    if quote.is_empty() {
        return refuse("quote the passage the comment is about");
    }
    let shown = &page.shown.text;
    let all: Vec<usize> = shown.match_indices(&quote).map(|(at, _)| at).collect();
    let at = match (all.as_slice(), line) {
        ([], _) => {
            return refuse(format!(
                "{path} does not hold this passage; read the file again, someone may have \
                 changed it"
            ));
        }
        ([one], _) => *one,
        (many, line) => {
            let on_line: Vec<usize> = many
                .iter()
                .copied()
                .filter(|at| Some(line_at_byte(shown, *at)) == line)
                .collect();
            let [one] = on_line.as_slice() else {
                return refuse(format!(
                    "this passage is in {path} {} times; quote more of it or give the line it \
                     starts on",
                    many.len()
                ));
            };
            *one
        }
    };
    let (start, end) = page.locate(at, at + quote.len())?;
    let cursor = |pos, side| {
        page.text
            .get_cursor(pos, side)
            .or_else(|| page.text.get_cursor(pos, Side::Middle))
            .map_or_else(Vec::new, |c| c.encode())
    };
    let id = new_id();
    let thread = doc.get_map(THREADS).insert_container(&id, LoroMap::new())?;
    thread.insert("file", page.id.as_str())?;
    thread.insert("start", cursor(start, Side::Right))?;
    thread.insert("end", cursor(end, Side::Left))?;
    thread.insert("quote", page.text.slice(start, end)?)?;
    thread.insert("resolved", false)?;
    add_message(
        &thread.insert_container("messages", LoroList::new())?,
        body,
        author,
    )?;
    Ok(id)
}

fn thread_of(doc: &LoroDoc, id: &str) -> Outcome<LoroMap> {
    child_map(&doc.get_map(THREADS), id)
        .ok_or_else(|| Refused(format!("there is no comment thread {id}")))
}

pub fn reply(doc: &LoroDoc, thread: &str, body: &str, author: &Author) -> Outcome<String> {
    let list = message_list(&thread_of(doc, thread)?)
        .ok_or_else(|| Refused("this thread is damaged".into()))?;
    add_message(&list, body, author)
}

/// Rewrites one of the author's own messages.
pub fn reword(
    doc: &LoroDoc,
    thread: &str,
    message: &str,
    body: &str,
    author: &Author,
) -> Outcome<()> {
    if body.trim().is_empty() {
        return refuse("a comment needs some text");
    }
    let maps = message_maps(&thread_of(doc, thread)?);
    let Some(found) = maps
        .iter()
        .find(|m| string(m, "id").as_deref() == Some(message))
    else {
        return refuse(format!("there is no message {message} in this thread"));
    };
    if string(found, "author").as_deref() != Some(&author.id) {
        return refuse("only its author can change a message; reply instead");
    }
    found.insert("body", body)?;
    found.insert("edited", true)?;
    Ok(())
}

pub fn resolve(doc: &LoroDoc, thread: &str, resolved: bool) -> Outcome<()> {
    thread_of(doc, thread)?.insert("resolved", resolved)?;
    Ok(())
}

// ---- Highlights -----------------------------------------------------------

/// What people have highlighted now, from the last presence frame of each
/// open editor (`web/src/sync/presence.ts` writes them).
#[must_use]
pub fn highlights(doc: &LoroDoc, frames: &[Vec<u8>]) -> Vec<Highlight> {
    // The room already left out old frames, and the browsers' clocks differ
    // from this one, so no entry times out here.
    const NEVER: i64 = 1 << 50;
    let pages = Page::all(doc);
    let mut out = Vec::new();
    for frame in frames {
        let store = EphemeralStore::new(NEVER);
        if store.apply(frame).is_err() {
            continue;
        }
        for state in store.get_all_states().into_values() {
            let LoroValue::Map(state) = state else {
                continue;
            };
            let text = |key: &str| match state.get(key) {
                Some(LoroValue::String(s)) => s.to_string(),
                _ => String::new(),
            };
            let end_of = |key: &str| match state.get(key) {
                Some(LoroValue::Binary(b)) => cursor_pos(doc, b),
                _ => None,
            };
            let file = text("file");
            let Some(page) = pages.iter().find(|p| p.id == file) else {
                continue;
            };
            let Some(anchor) = end_of("anchor") else {
                continue;
            };
            let len = page.text.len_unicode();
            let head = end_of("head").unwrap_or(anchor).min(len);
            let anchor = anchor.min(len);
            let (from, to) = (anchor.min(head), anchor.max(head));
            out.push(Highlight {
                user: text("user"),
                name: text("name"),
                path: page.path.clone(),
                line: page.line(from),
                text: page.text.slice(from, to).unwrap_or_default(),
            });
        }
    }
    out.sort_by(|a, b| (&a.name, &a.path, a.line).cmp(&(&b.name, &b.path, b.line)));
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project::files_in_view;
    use loro::ExportMode;
    use nisaba_sync::{check_commenter_update, configure_text_styles};

    fn author(id: &str) -> Author {
        Author {
            id: id.into(),
            now: 1_700_000_000_000,
        }
    }

    fn doc(text: &str) -> LoroDoc {
        let doc = LoroDoc::new();
        configure_text_styles(&doc);
        create_text(&doc, "main.typ", text).unwrap();
        doc.commit();
        doc
    }

    fn read(doc: &LoroDoc, view: View) -> String {
        files_in_view(doc, view)[0].text.clone().unwrap()
    }

    fn one(old: &str, new: &str) -> Vec<Edit> {
        vec![Edit {
            old: old.into(),
            new: new.into(),
            all: false,
        }]
    }

    /// Runs `change` on a copy as `who` and asks the room's own check whether
    /// a commenter may make it.
    fn as_commenter(
        doc: &LoroDoc,
        who: &str,
        change: impl FnOnce(&LoroDoc) -> Outcome<()>,
    ) -> bool {
        let copy = doc.fork();
        configure_text_styles(&copy);
        let before = copy.oplog_vv();
        change(&copy).unwrap();
        copy.commit();
        let update = copy.export(ExportMode::updates(&before)).unwrap();
        let allowed = check_commenter_update(doc, &update, who).is_ok();
        doc.import(&update).unwrap();
        allowed
    }

    #[test]
    fn a_suggestion_is_one_a_commenter_may_make_and_reads_back_applied() {
        let doc = doc("Barnacles 🦀 close at low tide.\n");
        assert!(as_commenter(&doc, "agent:a", |d| {
            edit(
                d,
                "main.typ",
                &one("🦀 close at low", "🦀 open at high"),
                How::Suggest,
                &author("agent:a"),
            )
            .map(drop)
        }));
        assert_eq!(
            read(&doc, View::Applied),
            "Barnacles 🦀 open at high tide.\n"
        );
        assert_eq!(
            read(&doc, View::Original),
            "Barnacles 🦀 close at low tide.\n"
        );
        let all = suggestions(&doc);
        assert_eq!(all.len(), 1);
        assert_eq!(
            (&*all[0].removes, &*all[0].adds),
            ("close at low", "open at high")
        );

        // Rewording its own suggestion leaves one suggestion.
        assert!(as_commenter(&doc, "agent:a", |d| {
            edit(
                d,
                "main.typ",
                &one("open at high", "gape at high"),
                How::Suggest,
                &author("agent:a"),
            )
            .map(drop)
        }));
        assert_eq!(
            read(&doc, View::Applied),
            "Barnacles 🦀 gape at high tide.\n"
        );
        assert_eq!(
            read(&doc, View::Original),
            "Barnacles 🦀 close at low tide.\n"
        );
        let all = suggestions(&doc);
        assert_eq!(all.len(), 1, "{all:?}");

        let rejected = doc.fork();
        decide(&rejected, &[all[0].id.clone()], false).unwrap();
        assert_eq!(
            read(&rejected, View::Written),
            "Barnacles 🦀 close at low tide.\n"
        );
        assert!(suggestions(&rejected).is_empty());
        decide(&doc, &[all[0].id.clone()], true).unwrap();
        assert_eq!(
            read(&doc, View::Written),
            "Barnacles 🦀 gape at high tide.\n"
        );
        assert!(suggestions(&doc).is_empty());
    }

    #[test]
    fn another_authors_suggestion_is_marked_and_not_erased() {
        let doc = doc("Low tide.\n");
        edit(
            &doc,
            "main.typ",
            &one("Low", "High"),
            How::Suggest,
            &author("kelp"),
        )
        .unwrap();
        doc.commit();
        assert!(as_commenter(&doc, "agent:a", |d| {
            edit(
                d,
                "main.typ",
                &one("High", "Neap"),
                How::Suggest,
                &author("agent:a"),
            )
            .map(drop)
        }));
        assert_eq!(read(&doc, View::Applied), "Neap tide.\n");
        assert_eq!(read(&doc, View::Original), "Low tide.\n");
        assert_eq!(suggestions(&doc).len(), 2);
    }

    #[test]
    fn a_direct_edit_beside_a_suggestion_does_not_join_it() {
        let doc = doc("Low tide.\n");
        let kelp = author("kelp");
        edit(
            &doc,
            "main.typ",
            &one("tide", "tide rises"),
            How::Suggest,
            &kelp,
        )
        .unwrap();
        doc.commit();
        edit(
            &doc,
            "main.typ",
            &one("rises.", "rises, then falls."),
            How::Direct,
            &kelp,
        )
        .unwrap();
        doc.commit();
        assert_eq!(read(&doc, View::Applied), "Low tide rises, then falls.\n");
        assert_eq!(read(&doc, View::Original), "Low tide, then falls.\n");
    }

    #[test]
    fn a_quote_must_be_there_once() {
        let doc = doc("tide\ntide\n");
        let kelp = author("kelp");
        let e = edit(&doc, "main.typ", &one("tide", "wave"), How::Direct, &kelp).unwrap_err();
        assert!(e.0.contains("lines 1, 2"), "{}", e.0);
        let e = edit(&doc, "main.typ", &one("moon", "sun"), How::Direct, &kelp).unwrap_err();
        assert!(e.0.contains("does not hold"), "{}", e.0);
        let all = [Edit {
            old: "tide".into(),
            new: "wave".into(),
            all: true,
        }];
        assert_eq!(edit(&doc, "main.typ", &all, How::Suggest, &kelp), Ok(2));
        assert_eq!(read(&doc, View::Applied), "wave\nwave\n");
    }

    #[test]
    fn windows_line_breaks_are_kept() {
        let doc = doc("one\r\ntwo\r\n");
        edit(
            &doc,
            "main.typ",
            &one("one\ntwo", "one\nhalf\ntwo"),
            How::Direct,
            &author("a"),
        )
        .unwrap();
        assert_eq!(read(&doc, View::Written), "one\r\nhalf\r\ntwo\r\n");
    }

    #[test]
    fn comments_carry_their_passage_and_follow_it() {
        let doc = doc("One.\nBarnacles close at low tide.\n");
        let mut id = String::new();
        assert!(as_commenter(&doc, "agent:a", |d| {
            id = comment(
                d,
                "main.typ",
                "low tide",
                None,
                "Always?",
                &author("agent:a"),
            )?;
            Ok(())
        }));
        assert!(as_commenter(&doc, "kelp", |d| {
            reply(d, &id, "Mostly.", &author("kelp")).map(drop)
        }));
        edit(
            &doc,
            "main.typ",
            &one("One.\n", "One.\nTwo.\n"),
            How::Direct,
            &author("kelp"),
        )
        .unwrap();
        edit(
            &doc,
            "main.typ",
            &one("low tide", "low spring tide"),
            How::Direct,
            &author("kelp"),
        )
        .unwrap();
        doc.commit();
        let all = threads(&doc);
        assert_eq!(all[0].line, Some(3));
        assert_eq!(all[0].quote, "low tide");
        assert_eq!(all[0].now_reads.as_deref(), Some("low spring tide"));
        assert_eq!(all[0].messages.len(), 2);
        let kelp = author("kelp");
        let first = all[0].messages[0].id.clone();
        assert!(reword(&doc, &id, &first, "Never.", &kelp).is_err());
        // A commenter may resolve only a thread it started.
        assert!(!as_commenter(&doc, "kelp", |d| resolve(d, &id, true)));
        edit(
            &doc,
            "main.typ",
            &one(" at low spring tide", ""),
            How::Direct,
            &kelp,
        )
        .unwrap();
        assert!(threads(&doc)[0].removed);
    }

    #[test]
    fn a_highlight_is_read_from_a_presence_frame() {
        let doc = doc("One.\nBarnacles close.\n");
        let page = Page::find(&doc, "main.typ").unwrap();
        let store = EphemeralStore::new(30_000);
        let cursor = |pos| {
            LoroValue::Binary(
                page.text
                    .get_cursor(pos, Side::Middle)
                    .unwrap()
                    .encode()
                    .into(),
            )
        };
        let state: HashMap<String, LoroValue> = [
            ("user".to_owned(), "kelp".into()),
            ("name".to_owned(), "Kelp".into()),
            ("file".to_owned(), page.id.as_str().into()),
            ("anchor".to_owned(), cursor(14)),
            ("head".to_owned(), cursor(5)),
        ]
        .into();
        store.set("1", state);
        let all = highlights(&doc, &[store.encode_all(), b"noise".to_vec()]);
        assert_eq!(all.len(), 1);
        assert_eq!((all[0].line, &*all[0].text), (2, "Barnacles"));
    }

    #[test]
    fn files_do_not_collide() {
        let doc = doc("");
        edit(
            &doc,
            "main.typ",
            &one("", "= Kelp"),
            How::Direct,
            &author("a"),
        )
        .unwrap();
        assert!(create_text(&doc, "main.typ", "").is_err());
        assert!(create_text(&doc, "main.typ/x.typ", "").is_err());
        assert!(create_text(&doc, "../x.typ", "").is_err());
        create_text(&doc, "parts/a.typ", "a").unwrap();
        assert!(move_file(&doc, "main.typ", "parts").is_err());
        move_file(&doc, "main.typ", "paper.typ").unwrap();
        delete_file(&doc, "parts/a.typ").unwrap();
        assert_eq!(files_in_view(&doc, View::Written)[0].path, "paper.typ");
    }
}
