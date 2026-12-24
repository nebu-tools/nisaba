//! Text layer extraction and bidirectional source ↔ preview coordinate mapping.

use std::ops::Range;
use std::sync::OnceLock;

use typst::layout::{Abs, Frame, FrameItem, Point, Transform};
use typst::syntax::{FileId, Source, Span, VirtualRoot};
use typst::visualize::Geometry;
use typst_layout::PagedDocument;

use crate::{Entry, ProjectWorld};

/// A merged axis-aligned bounding rectangle on a rendered page, in Typst points from top-left.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct PageRect {
    /// 0-based page index.
    pub page: usize,
    /// Left coordinate in points from the page's left edge.
    pub x: f32,
    /// Top coordinate in points from the page's top edge.
    pub y: f32,
    /// Width in points.
    pub width: f32,
    /// Height in points.
    pub height: f32,
}

/// A UTF-16 source range within a project-owned file.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct SourceRange {
    /// Project-relative file path.
    pub path: String,
    /// Start offset in UTF-16 code units.
    pub start: usize,
    /// End offset in UTF-16 code units.
    pub end: usize,
}

/// One typeset text run on a page, in Typst points from the page's top-left.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct TextRun {
    pub text: String,
    /// Distance in pt from the page's left edge to the transformed top-left of the run box.
    pub x: f32,
    /// Distance in pt from the page's top edge to the transformed top-left of the run box.
    pub y: f32,
    /// Un-transformed advance width in pt (transformed by `transform`).
    pub width: f32,
    /// Un-transformed box height in pt (ascender to descender; transformed by `transform`).
    pub height: f32,
    /// Un-transformed font size in pt (transformed by `transform`).
    pub size: f32,
    /// 2x2 affine linear matrix `[a, b, c, d]` (`[sx, ky, kx, sy]`) in CSS `matrix(a, b, c, d, 0, 0)` order.
    pub transform: [f32; 4],
}

#[expect(
    clippy::cast_possible_truncation,
    reason = "Typst page coordinates in points fit cleanly in f32"
)]
fn pt_f32(v: f64) -> f32 {
    v as f32
}

/// Converts a UTF-8 byte offset in `text` to a UTF-16 code-unit offset.
pub(crate) fn byte_to_utf16(text: &str, byte: usize) -> usize {
    let mut b = byte.min(text.len());
    while b > 0 && !text.is_char_boundary(b) {
        b -= 1;
    }
    text[..b].encode_utf16().count()
}

/// Converts a UTF-16 code-unit offset in `source` to a UTF-8 byte offset. An
/// offset inside a surrogate pair gives the start of that character.
pub(crate) fn utf16_to_byte(source: &Source, utf16: usize) -> usize {
    let (text, lines) = (source.text(), source.lines());
    let byte = lines.utf16_to_byte(utf16).unwrap_or(text.len());
    // Typst's line index rounds up to the next character.
    if lines.byte_to_utf16(byte).is_some_and(|found| found > utf16) {
        text.floor_char_boundary(byte - 1)
    } else {
        byte
    }
}

/// Asks for the ranges of glyphs in order. Neighbouring glyphs mostly come
/// from one syntax node, so it remembers the last answer.
struct GlyphRanges<'a> {
    world: &'a ProjectWorld,
    last: Option<(Span, Option<Range<usize>>)>,
}

impl<'a> GlyphRanges<'a> {
    fn new(world: &'a ProjectWorld) -> Self {
        Self { world, last: None }
    }

    fn get(&mut self, span: Span) -> Option<Range<usize>> {
        if let Some((last, range)) = &self.last
            && *last == span
        {
            return range.clone();
        }
        let range = self.world.span_range(span);
        self.last = Some((span, range.clone()));
        range
    }
}

/// The project source the glyphs of one text run come from.
enum RunSource {
    /// Generated text, or text of a package.
    None,
    /// One file, with the first and the last glyph offset in it.
    One(FileId, usize, usize),
    /// More than one file.
    Many,
}

/// Where each text run of a layout comes from, in the order the frames hold
/// them. Finding a source range then looks only into runs that may hold it.
/// It is made for one layout and one state of the files.
pub(crate) struct RunSources(Vec<RunSource>);

impl RunSources {
    pub(crate) fn new(world: &ProjectWorld, document: &PagedDocument) -> Self {
        let mut out = Vec::new();
        for page in document.pages() {
            Self::visit(world, &page.frame, &mut out);
        }
        Self(out)
    }

    fn visit(world: &ProjectWorld, frame: &Frame, out: &mut Vec<RunSource>) {
        for (_, item) in frame.items() {
            match item {
                FrameItem::Group(group) => Self::visit(world, &group.frame, out),
                FrameItem::Text(text) => out.push(Self::of(world, text)),
                _ => {}
            }
        }
    }

    fn of(world: &ProjectWorld, text: &typst::text::TextItem) -> RunSource {
        let mut ranges = GlyphRanges::new(world);
        let mut found = RunSource::None;
        for glyph in &text.glyphs {
            let (span, offset) = glyph.span;
            let Some(id) = span.id() else { continue };
            if !matches!(id.get().root(), VirtualRoot::Project) {
                continue;
            }
            let Some(range) = ranges.get(span) else {
                continue;
            };
            let at = glyph_byte(&range, offset);
            found = match found {
                RunSource::None => RunSource::One(id, at, at),
                RunSource::One(file, first, last) if file == id => {
                    RunSource::One(file, first.min(at), last.max(at))
                }
                _ => return RunSource::Many,
            };
        }
        found
    }
}

/// The source byte a glyph starts at, `offset` bytes into its node.
fn glyph_byte(range: &Range<usize>, offset: u16) -> usize {
    (range.start + usize::from(offset)).min(range.end)
}

/// Extracts all text runs on page `index`.
pub(crate) fn page_text(document: Option<&PagedDocument>, index: usize) -> Vec<TextRun> {
    let Some(page) = document.and_then(|doc| doc.pages().get(index)) else {
        return Vec::new();
    };
    let mut runs = Vec::new();
    collect_text_runs(&page.frame, Transform::identity(), &mut runs);
    runs
}

fn collect_text_runs(frame: &Frame, ts: Transform, out: &mut Vec<TextRun>) {
    for (pos, item) in frame.items() {
        let item_ts = ts.pre_concat(Transform::translate(pos.x, pos.y));
        match item {
            FrameItem::Group(group) => {
                collect_text_runs(&group.frame, item_ts.pre_concat(group.transform), out);
            }
            FrameItem::Text(text) => {
                if text.text.is_empty() {
                    continue;
                }
                let metrics = text.font.metrics();
                let ascender = metrics.ascender.at(text.size);
                let descender = metrics.descender.at(text.size);
                let raw_height = (ascender - descender).max(text.size);
                let top_left = Point::new(Abs::zero(), -ascender).transform(item_ts);

                let clean = |v: f64| if v.abs() < 1e-6 { 0.0 } else { pt_f32(v) };
                let transform = [
                    clean(item_ts.sx.get()),
                    clean(item_ts.ky.get()),
                    clean(item_ts.kx.get()),
                    clean(item_ts.sy.get()),
                ];

                out.push(TextRun {
                    text: text.text.to_string(),
                    x: pt_f32(top_left.x.to_pt()),
                    y: pt_f32(top_left.y.to_pt()),
                    width: pt_f32(text.width().to_pt()),
                    height: pt_f32(raw_height.to_pt()),
                    size: pt_f32(text.size.to_pt()),
                    transform,
                });
            }
            FrameItem::Shape(..)
            | FrameItem::Image(..)
            | FrameItem::Link(..)
            | FrameItem::Tag(..) => {}
        }
    }
}

/// Tolerance in page points when clicking slightly outside a text box (e.g. leading/margins).
const HIT_TOLERANCE_PT: f64 = 12.0;

struct Hit {
    dist: f64,
    is_text: bool,
    path: String,
    utf16_offset: usize,
}

impl Hit {
    fn better_than(&self, other: &Self) -> bool {
        const EPS: f64 = 1e-4;
        if (self.dist - other.dist).abs() <= EPS {
            self.is_text && !other.is_text
        } else {
            self.dist < other.dist
        }
    }
}

/// Resolves a Typst `Span` (with optional byte offset inside the span) to a
/// project-relative path and UTF-16 offset, ignoring external packages and
/// files not owned by the project.
pub(crate) fn resolve_project_span(
    world: &ProjectWorld,
    span: Span,
    span_offset: usize,
) -> Option<(String, usize)> {
    let id = span.id()?;
    let rooted = id.get();
    if !matches!(rooted.root(), VirtualRoot::Project) {
        return None;
    }
    let Entry::Text(file) = world.files.get(&id)? else {
        return None;
    };
    let source = file.source();
    let range = world.span_range(span)?;
    let byte = (range.start + span_offset).min(range.end);
    let path = rooted.vpath().get_without_slash().to_owned();
    Some((path, byte_to_utf16(source.text(), byte)))
}

/// Maps a click at `(x, y)` pt on page `index` to `(path, utf16_offset)`.
pub(crate) fn source_at(
    world: &ProjectWorld,
    document: Option<&PagedDocument>,
    index: usize,
    x: f32,
    y: f32,
) -> Option<(String, usize)> {
    let page = document?.pages().get(index)?;
    let target = Point::new(Abs::pt(f64::from(x)), Abs::pt(f64::from(y)));
    let mut best: Option<Hit> = None;
    search_source_at(world, &page.frame, Transform::identity(), target, &mut best);
    best.and_then(|hit| {
        if hit.dist <= HIT_TOLERANCE_PT {
            Some((hit.path, hit.utf16_offset))
        } else {
            None
        }
    })
}

fn record_hit(best: &mut Option<Hit>, candidate: Hit) {
    if candidate.dist <= HIT_TOLERANCE_PT && best.as_ref().is_none_or(|b| candidate.better_than(b))
    {
        *best = Some(candidate);
    }
}

fn hit_test_text(
    world: &ProjectWorld,
    text: &typst::text::TextItem,
    item_ts: Transform,
    page_target: Point,
    best: &mut Option<Hit>,
) {
    if text.glyphs.is_empty() {
        return;
    }
    let Some(inv) = item_ts.invert() else {
        return;
    };
    let local = page_target.transform(inv);
    let metrics = text.font.metrics();
    let ascender = metrics.ascender.at(text.size);
    let descender = metrics.descender.at(text.size);
    let height = (ascender - descender).max(text.size);
    let top = -ascender.to_pt();
    let bottom = top + height.to_pt();
    let width = text.width().to_pt();

    let clamped_x = local.x.to_pt().clamp(0.0, width);
    let clamped_y = local.y.to_pt().clamp(top, bottom);
    let nearest_page = Point::new(Abs::pt(clamped_x), Abs::pt(clamped_y)).transform(item_ts);
    let dist = (nearest_page.x - page_target.x)
        .to_pt()
        .hypot((nearest_page.y - page_target.y).to_pt());

    if dist > HIT_TOLERANCE_PT {
        return;
    }

    let mut cursor_x = 0.0_f64;
    let mut picked: Option<(f64, String, usize)> = None;
    for glyph in &text.glyphs {
        let adv = glyph.x_advance.at(text.size).to_pt();
        let mid = cursor_x + adv * 0.5;
        let glyph_dist = (local.x.to_pt() - mid).abs();
        if let Some((path, utf16_offset)) =
            resolve_project_span(world, glyph.span.0, usize::from(glyph.span.1))
            && picked.as_ref().is_none_or(|(d, _, _)| glyph_dist < *d)
        {
            picked = Some((glyph_dist, path, utf16_offset));
        }
        cursor_x += adv;
    }

    if let Some((_, path, utf16_offset)) = picked {
        record_hit(
            best,
            Hit {
                dist,
                is_text: true,
                path,
                utf16_offset,
            },
        );
    }
}

fn hit_test_box(
    world: &ProjectWorld,
    span: Span,
    bounds: (f64, f64, f64, f64),
    item_ts: Transform,
    page_target: Point,
    best: &mut Option<Hit>,
) {
    let Some((path, utf16_offset)) = resolve_project_span(world, span, 0) else {
        return;
    };
    let Some(inv) = item_ts.invert() else {
        return;
    };
    let local = page_target.transform(inv);
    let (min_x, max_x, min_y, max_y) = bounds;
    let clamped_x = local.x.to_pt().clamp(min_x, max_x);
    let clamped_y = local.y.to_pt().clamp(min_y, max_y);
    let nearest_page = Point::new(Abs::pt(clamped_x), Abs::pt(clamped_y)).transform(item_ts);
    let dist = (nearest_page.x - page_target.x)
        .to_pt()
        .hypot((nearest_page.y - page_target.y).to_pt());
    record_hit(
        best,
        Hit {
            dist,
            is_text: false,
            path,
            utf16_offset,
        },
    );
}

fn search_source_at(
    world: &ProjectWorld,
    frame: &Frame,
    ts: Transform,
    page_target: Point,
    best: &mut Option<Hit>,
) {
    for (pos, item) in frame.items() {
        let item_ts = ts.pre_concat(Transform::translate(pos.x, pos.y));
        match item {
            FrameItem::Group(group) => {
                search_source_at(
                    world,
                    &group.frame,
                    item_ts.pre_concat(group.transform),
                    page_target,
                    best,
                );
            }
            FrameItem::Text(text) => hit_test_text(world, text, item_ts, page_target, best),
            FrameItem::Shape(shape, span) => {
                let bounds = match &shape.geometry {
                    Geometry::Line(pt) => (
                        pt.x.to_pt().min(0.0),
                        pt.x.to_pt().max(0.0),
                        pt.y.to_pt().min(0.0),
                        pt.y.to_pt().max(0.0),
                    ),
                    Geometry::Rect(size) => {
                        (0.0, size.x.to_pt().max(0.0), 0.0, size.y.to_pt().max(0.0))
                    }
                    Geometry::Curve(curve) => {
                        let rect = curve.bbox(shape.stroke.as_ref());
                        (
                            rect.min.x.to_pt(),
                            rect.max.x.to_pt(),
                            rect.min.y.to_pt(),
                            rect.max.y.to_pt(),
                        )
                    }
                };
                hit_test_box(world, *span, bounds, item_ts, page_target, best);
            }
            FrameItem::Image(_, size, span) => {
                let bounds = (0.0, size.x.to_pt().max(0.0), 0.0, size.y.to_pt().max(0.0));
                hit_test_box(world, *span, bounds, item_ts, page_target, best);
            }
            FrameItem::Link(..) | FrameItem::Tag(..) => {}
        }
    }
}

struct PreviewMatch {
    /// Distance in UTF-8 bytes from the cursor to the span (`0` if inside the span).
    byte_dist: usize,
    /// Span length in bytes (smaller = more specific).
    span_len: usize,
    /// Distance in bytes from the cursor to the specific glyph offset (if text).
    glyph_dist: usize,
    page: usize,
    x: f32,
    y: f32,
}

/// Maps `(path, utf16_offset)` in source to deduplicated `(page, x_pt, y_pt)`
/// locations on the compiled pages, sorted by `(page, y, x)`.
pub(crate) fn preview_at(
    world: &ProjectWorld,
    document: Option<&PagedDocument>,
    path: &str,
    utf16_offset: usize,
) -> Vec<(usize, f32, f32)> {
    let Ok(target_id) = crate::file_id(path) else {
        return Vec::new();
    };
    let Some(Entry::Text(file)) = world.files.get(&target_id) else {
        return Vec::new();
    };
    let source = file.source();
    let Some(document) = document else {
        return Vec::new();
    };

    let byte_offset = utf16_to_byte(source, utf16_offset);
    let mut matches = Vec::new();
    for (page_index, page) in document.pages().iter().enumerate() {
        search_preview_at(
            world,
            target_id,
            byte_offset,
            page_index,
            &page.frame,
            Transform::identity(),
            &mut matches,
        );
    }

    if matches.is_empty() {
        return Vec::new();
    }

    let min_byte_dist = matches.iter().map(|m| m.byte_dist).min().unwrap();
    let best_tier: Vec<&PreviewMatch> = matches
        .iter()
        .filter(|m| m.byte_dist == min_byte_dist)
        .collect();

    let min_span_len = best_tier.iter().map(|m| m.span_len).min().unwrap();
    let best_span: Vec<&PreviewMatch> = best_tier
        .into_iter()
        .filter(|m| m.span_len == min_span_len)
        .collect();

    let min_glyph_dist = best_span.iter().map(|m| m.glyph_dist).min().unwrap();
    let mut coords: Vec<(usize, f32, f32)> = best_span
        .into_iter()
        .filter(|m| m.glyph_dist == min_glyph_dist)
        .map(|m| (m.page, m.x, m.y))
        .collect();

    coords.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.2.total_cmp(&b.2))
            .then_with(|| a.1.total_cmp(&b.1))
    });

    // Deduplicate points within 1 pt of each other on the same page.
    let mut deduped: Vec<(usize, f32, f32)> = Vec::with_capacity(coords.len());
    for pt in coords {
        let duplicate = deduped.last().is_some_and(|prev| {
            prev.0 == pt.0 && (prev.1 - pt.1).abs() < 1.0 && (prev.2 - pt.2).abs() < 1.0
        });
        if !duplicate {
            deduped.push(pt);
        }
    }
    deduped
}

fn span_distance(range: &std::ops::Range<usize>, byte_offset: usize) -> usize {
    if byte_offset < range.start {
        range.start - byte_offset
    } else {
        byte_offset.saturating_sub(range.end)
    }
}

fn search_preview_at(
    world: &ProjectWorld,
    target_id: FileId,
    byte_offset: usize,
    page_index: usize,
    frame: &Frame,
    ts: Transform,
    out: &mut Vec<PreviewMatch>,
) {
    for (pos, item) in frame.items() {
        let item_ts = ts.pre_concat(Transform::translate(pos.x, pos.y));
        match item {
            FrameItem::Group(group) => {
                search_preview_at(
                    world,
                    target_id,
                    byte_offset,
                    page_index,
                    &group.frame,
                    item_ts.pre_concat(group.transform),
                    out,
                );
            }
            FrameItem::Text(text) => {
                let metrics = text.font.metrics();
                let ascender = metrics.ascender.at(text.size);
                let mut ranges = GlyphRanges::new(world);
                let mut cursor_x = 0.0_f64;
                let mut best_in_run: Option<(usize, usize, usize, f64)> = None;

                for glyph in &text.glyphs {
                    let adv = glyph.x_advance.at(text.size).to_pt();
                    let span = glyph.span.0;
                    if span.id() == Some(target_id)
                        && let Some(range) = ranges.get(span)
                    {
                        let b_dist = span_distance(&range, byte_offset);
                        let s_len = range.len();
                        let glyph_byte = (range.start + usize::from(glyph.span.1)).min(range.end);
                        let g_dist = byte_offset.abs_diff(glyph_byte);
                        let key = (b_dist, s_len, g_dist);
                        if best_in_run.is_none_or(|(bd, sl, gd, _)| key < (bd, sl, gd)) {
                            best_in_run = Some((b_dist, s_len, g_dist, cursor_x));
                        }
                    }
                    cursor_x += adv;
                }

                if let Some((byte_dist, span_len, glyph_dist, gx)) = best_in_run {
                    let pt = Point::new(Abs::pt(gx), -ascender).transform(item_ts);
                    out.push(PreviewMatch {
                        byte_dist,
                        span_len,
                        glyph_dist,
                        page: page_index,
                        x: pt_f32(pt.x.to_pt()),
                        y: pt_f32(pt.y.to_pt()),
                    });
                }
            }
            FrameItem::Shape(_, span) | FrameItem::Image(_, _, span) => {
                if span.id() == Some(target_id)
                    && let Some(range) = world.span_range(*span)
                {
                    let pt = Point::zero().transform(item_ts);
                    out.push(PreviewMatch {
                        byte_dist: span_distance(&range, byte_offset),
                        span_len: range.len(),
                        glyph_dist: 0,
                        page: page_index,
                        x: pt_f32(pt.x.to_pt()),
                        y: pt_f32(pt.y.to_pt()),
                    });
                }
            }
            FrameItem::Link(..) | FrameItem::Tag(..) => {}
        }
    }
}

/// Transforms a local rectangle `[x0, x1] × [y0, y1]` into an axis-aligned page-space box.
fn transformed_bbox(x0: f64, y0: f64, x1: f64, y1: f64, ts: Transform) -> (f64, f64, f64, f64) {
    let corners = [
        Point::new(Abs::pt(x0), Abs::pt(y0)).transform(ts),
        Point::new(Abs::pt(x1), Abs::pt(y0)).transform(ts),
        Point::new(Abs::pt(x0), Abs::pt(y1)).transform(ts),
        Point::new(Abs::pt(x1), Abs::pt(y1)).transform(ts),
    ];
    let mut min_x = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    for pt in corners {
        let px = pt.x.to_pt();
        let py = pt.y.to_pt();
        min_x = min_x.min(px);
        max_x = max_x.max(px);
        min_y = min_y.min(py);
        max_y = max_y.max(py);
    }
    (min_x, min_y, max_x, max_y)
}

/// Maps a UTF-16 source range in `path` to merged line bounding boxes on rendered pages.
pub(crate) fn range_rects(
    world: &ProjectWorld,
    document: Option<&PagedDocument>,
    runs: &OnceLock<RunSources>,
    path: &str,
    start_utf16: usize,
    end_utf16: usize,
) -> Vec<PageRect> {
    let Ok(target_id) = crate::file_id(path) else {
        return Vec::new();
    };
    let Some(Entry::Text(file)) = world.files.get(&target_id) else {
        return Vec::new();
    };
    let source = file.source();
    let Some(document) = document else {
        return Vec::new();
    };

    let (u_start, u_end) = if start_utf16 <= end_utf16 {
        (start_utf16, end_utf16)
    } else {
        (end_utf16, start_utf16)
    };
    let start_byte = utf16_to_byte(source, u_start);
    let end_byte = utf16_to_byte(source, u_end);

    if start_byte == end_byte {
        let mut best: Option<(usize, usize, usize, PageRect)> = None;
        for (page_index, page) in document.pages().iter().enumerate() {
            search_caret_rect(
                world,
                target_id,
                start_byte,
                page_index,
                &page.frame,
                Transform::identity(),
                &mut best,
            );
        }
        return best.map(|(_, _, _, r)| vec![r]).unwrap_or_default();
    }

    let runs = runs.get_or_init(|| RunSources::new(world, document));
    let mut search = RangeSearch {
        world,
        target_id,
        start_byte,
        end_byte,
        runs: runs.0.iter(),
        text: Vec::new(),
        fallback: Vec::new(),
    };
    for (page_index, page) in document.pages().iter().enumerate() {
        search.visit(page_index, &page.frame, Transform::identity());
    }
    let raw = if search.text.is_empty() {
        search.fallback
    } else {
        search.text
    };
    merge_line_rects(raw)
}

/// Extra bottom padding in pt added to highlight rectangles so underlines
/// and bottom borders sit cleanly below the baseline and glyph descenders.
const HIGHLIGHT_BOTTOM_PAD_PT: f64 = 0.5;

/// Returns the local vertical `(top, bottom)` highlight box relative to a
/// `TextItem`'s baseline (`0.0`, Y-down), covering the full typographic box
/// from `-ascender` to `-descender` (using the deeper of typographic and
/// `hhea` descenders, clamped `<= 0` so `bottom >= baseline`) plus a small
/// bottom pad so bottom borders never slice through glyphs.
fn highlight_vertical_bounds(text: &typst::text::TextItem) -> (f64, f64) {
    let metrics = text.font.metrics();
    let ascender = metrics.ascender.at(text.size);
    let typ_desc = metrics.descender.at(text.size);
    let hhea_desc = text.font.to_em(text.font.ttf().descender()).at(text.size);
    let descender = typ_desc.min(hhea_desc).min(Abs::zero());
    let raw_height = (ascender - descender).max(text.size);
    let top = -ascender.to_pt();
    let bottom = (top + raw_height.to_pt()).max(-descender.to_pt()) + HIGHLIGHT_BOTTOM_PAD_PT;
    (top, bottom)
}

fn search_caret_rect(
    world: &ProjectWorld,
    target_id: FileId,
    byte_offset: usize,
    page_index: usize,
    frame: &Frame,
    ts: Transform,
    best: &mut Option<(usize, usize, usize, PageRect)>,
) {
    for (pos, item) in frame.items() {
        let item_ts = ts.pre_concat(Transform::translate(pos.x, pos.y));
        match item {
            FrameItem::Group(group) => {
                search_caret_rect(
                    world,
                    target_id,
                    byte_offset,
                    page_index,
                    &group.frame,
                    item_ts.pre_concat(group.transform),
                    best,
                );
            }
            FrameItem::Text(text) => {
                let (base_top, base_bottom) = highlight_vertical_bounds(text);
                let mut ranges = GlyphRanges::new(world);
                let mut cursor_x = 0.0_f64;

                for glyph in &text.glyphs {
                    let adv = glyph.x_advance.at(text.size).to_pt();
                    let span = glyph.span.0;
                    if span.id() == Some(target_id)
                        && let Some(range) = ranges.get(span)
                    {
                        let b_dist = span_distance(&range, byte_offset);
                        let s_len = range.len();
                        let glyph_byte = (range.start + usize::from(glyph.span.1)).min(range.end);
                        let g_dist = byte_offset.abs_diff(glyph_byte);
                        let key = (b_dist, s_len, g_dist);
                        if best
                            .as_ref()
                            .is_none_or(|(bd, sl, gd, _)| key < (*bd, *sl, *gd))
                        {
                            let dy = -glyph.y_offset.at(text.size).to_pt();
                            let (x0, y0, x1, y1) = transformed_bbox(
                                cursor_x,
                                base_top + dy,
                                cursor_x + adv.max(1.5),
                                base_bottom + dy,
                                item_ts,
                            );
                            *best = Some((
                                b_dist,
                                s_len,
                                g_dist,
                                PageRect {
                                    page: page_index,
                                    x: pt_f32(x0),
                                    y: pt_f32(y0),
                                    width: pt_f32((x1 - x0).max(1.5)),
                                    height: pt_f32((y1 - y0).max(1.0)),
                                },
                            ));
                        }
                    }
                    cursor_x += adv;
                }
            }
            FrameItem::Shape(..)
            | FrameItem::Image(..)
            | FrameItem::Link(..)
            | FrameItem::Tag(..) => {}
        }
    }
}

/// Collects the boxes of the glyphs from one source range.
struct RangeSearch<'a> {
    world: &'a ProjectWorld,
    target_id: FileId,
    start_byte: usize,
    end_byte: usize,
    /// The sources of the text runs not visited yet.
    runs: std::slice::Iter<'a, RunSource>,
    text: Vec<PageRect>,
    /// Boxes of images, for a range that holds no text.
    fallback: Vec<PageRect>,
}

impl RangeSearch<'_> {
    fn visit(&mut self, page: usize, frame: &Frame, ts: Transform) {
        for (pos, item) in frame.items() {
            let item_ts = ts.pre_concat(Transform::translate(pos.x, pos.y));
            match item {
                FrameItem::Group(group) => {
                    self.visit(page, &group.frame, item_ts.pre_concat(group.transform));
                }
                FrameItem::Text(text) => {
                    let may_match = match self.runs.next() {
                        Some(&RunSource::One(id, first, last)) => {
                            id == self.target_id && first < self.end_byte && last >= self.start_byte
                        }
                        Some(RunSource::Many) => true,
                        Some(RunSource::None) | None => false,
                    };
                    if may_match {
                        self.visit_text(page, text, item_ts);
                    }
                }
                FrameItem::Image(_, size, span) => {
                    if span.id() == Some(self.target_id)
                        && self.world.span_range(*span).is_some_and(|range| {
                            range.start < self.end_byte && range.end > self.start_byte
                        })
                    {
                        push_transformed_rect(
                            page,
                            0.0,
                            0.0,
                            size.x.to_pt().max(0.0),
                            size.y.to_pt().max(0.0),
                            item_ts,
                            &mut self.fallback,
                        );
                    }
                }
                FrameItem::Shape(..) | FrameItem::Link(..) | FrameItem::Tag(..) => {}
            }
        }
    }

    fn visit_text(&mut self, page: usize, text: &typst::text::TextItem, ts: Transform) {
        let (base_top, base_bottom) = highlight_vertical_bounds(text);
        let mut ranges = GlyphRanges::new(self.world);
        let mut cursor_x = 0.0_f64;
        let mut active: Option<(f64, f64, f64, f64)> = None;
        for glyph in &text.glyphs {
            let adv = glyph.x_advance.at(text.size).to_pt();
            let (span, offset) = glyph.span;
            let matches = span.id() == Some(self.target_id)
                && ranges.get(span).is_some_and(|range| {
                    (self.start_byte..self.end_byte).contains(&glyph_byte(&range, offset))
                });
            if matches {
                let dy = -glyph.y_offset.at(text.size).to_pt();
                let g_top = base_top + dy;
                let g_bottom = base_bottom + dy;
                match &mut active {
                    Some((_, gx1, min_t, max_b)) => {
                        *gx1 = cursor_x + adv;
                        *min_t = min_t.min(g_top);
                        *max_b = max_b.max(g_bottom);
                    }
                    None => active = Some((cursor_x, cursor_x + adv, g_top, g_bottom)),
                }
            } else if let Some((gx0, gx1, min_t, max_b)) = active.take() {
                push_transformed_rect(page, gx0, min_t, gx1, max_b, ts, &mut self.text);
            }
            cursor_x += adv;
        }
        if let Some((gx0, gx1, min_t, max_b)) = active {
            push_transformed_rect(page, gx0, min_t, gx1, max_b, ts, &mut self.text);
        }
    }
}

fn push_transformed_rect(
    page: usize,
    x0: f64,
    y0: f64,
    x1: f64,
    y1: f64,
    ts: Transform,
    out: &mut Vec<PageRect>,
) {
    let (min_x, min_y, max_x, max_y) = transformed_bbox(x0, y0, x1, y1, ts);
    let width = max_x - min_x;
    let height = max_y - min_y;
    if width > 0.0 && height > 0.0 {
        out.push(PageRect {
            page,
            x: pt_f32(min_x),
            y: pt_f32(min_y),
            width: pt_f32(width),
            height: pt_f32(height),
        });
    }
}

/// Merges adjacent/overlapping rects on the same page and visual line.
fn merge_line_rects(mut rects: Vec<PageRect>) -> Vec<PageRect> {
    if rects.is_empty() {
        return rects;
    }
    rects.sort_by(|a, b| {
        a.page
            .cmp(&b.page)
            .then_with(|| a.y.total_cmp(&b.y))
            .then_with(|| a.x.total_cmp(&b.x))
    });

    let mut merged: Vec<PageRect> = Vec::with_capacity(rects.len());
    for rect in rects {
        if let Some(prev) = merged.last_mut()
            && prev.page == rect.page
            && same_line(prev, &rect)
            && horizontally_close(prev, &rect)
        {
            let x0 = prev.x.min(rect.x);
            let y0 = prev.y.min(rect.y);
            let x1 = (prev.x + prev.width).max(rect.x + rect.width);
            let y1 = (prev.y + prev.height).max(rect.y + rect.height);
            prev.x = x0;
            prev.y = y0;
            prev.width = x1 - x0;
            prev.height = y1 - y0;
            continue;
        }
        merged.push(rect);
    }
    merged
}

fn same_line(a: &PageRect, b: &PageRect) -> bool {
    let overlap = (a.y + a.height).min(b.y + b.height) - a.y.max(b.y);
    let min_h = a.height.min(b.height).max(1.0);
    overlap >= min_h * 0.45
}

fn horizontally_close(a: &PageRect, b: &PageRect) -> bool {
    let line_h = a.height.max(b.height);
    let gap = b.x - (a.x + a.width);
    gap <= line_h * 0.75
}

struct GlyphBox {
    x_min: f64,
    x_max: f64,
    y_min: f64,
    y_max: f64,
    path: String,
    byte_start: usize,
    byte_end: usize,
}

/// Resolves a drag/text-selection range `(x1, y1)` → `(x2, y2)` on `page` back to
/// a UTF-16 [`SourceRange`] in the underlying project source file.
pub(crate) fn source_range_at(
    world: &ProjectWorld,
    document: Option<&PagedDocument>,
    page: usize,
    x1: f32,
    y1: f32,
    x2: f32,
    y2: f32,
) -> Option<SourceRange> {
    let doc_page = document?.pages().get(page)?;
    let mut glyphs = Vec::new();
    collect_glyph_boxes(world, &doc_page.frame, Transform::identity(), &mut glyphs);
    if glyphs.is_empty() {
        return None;
    }

    let (px1, py1, px2, py2) = (f64::from(x1), f64::from(y1), f64::from(x2), f64::from(y2));
    // Normalize into reading order (top-to-bottom, then left-to-right).
    let (sx, sy, ex, ey) = if (py1 - py2).abs() <= 4.0 {
        if px1 <= px2 {
            (px1, py1, px2, py2)
        } else {
            (px2, py2, px1, py1)
        }
    } else if py1 < py2 {
        (px1, py1, px2, py2)
    } else {
        (px2, py2, px1, py1)
    };

    let same_sel_line = {
        let mid_line_h = glyphs
            .iter()
            .map(|g| g.y_max - g.y_min)
            .fold(0.0_f64, f64::max)
            .clamp(8.0, 24.0);
        (ey - sy).abs() <= mid_line_h * 0.65
    };

    let selected: Vec<&GlyphBox> = glyphs
        .iter()
        .filter(|g| {
            let cy = (g.y_min + g.y_max) * 0.5;
            let gh = (g.y_max - g.y_min).max(1.0);
            let pad = gh * 0.35;
            if same_sel_line {
                let target_y = (sy + ey) * 0.5;
                cy >= g.y_min - pad
                    && target_y >= g.y_min - pad
                    && target_y <= g.y_max + pad
                    && g.x_max >= sx
                    && g.x_min <= ex
            } else {
                let on_first = sy >= g.y_min - pad && sy <= g.y_max + pad;
                let on_last = ey >= g.y_min - pad && ey <= g.y_max + pad;
                if on_first && on_last {
                    g.x_max >= sx && g.x_min <= ex
                } else if on_first {
                    g.x_max >= sx
                } else if on_last {
                    g.x_min <= ex
                } else {
                    cy > sy && cy < ey
                }
            }
        })
        .collect();

    if selected.is_empty() {
        // Fall back to snapping the start/end points via `source_at`.
        let (path, a) = source_at(world, document, page, x1, y1)?;
        let (path2, b) = source_at(world, document, page, x2, y2).unwrap_or((path.clone(), a));
        if path != path2 {
            return Some(SourceRange {
                path,
                start: a,
                end: a,
            });
        }
        return Some(SourceRange {
            path,
            start: a.min(b),
            end: a.max(b),
        });
    }

    // Pick the file owning the most selected glyphs.
    let mut counts: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
    for g in &selected {
        *counts.entry(g.path.as_str()).or_insert(0) += 1;
    }
    let best_path = selected
        .iter()
        .map(|g| g.path.as_str())
        .max_by_key(|p| counts[*p])?
        .to_owned();

    let mut min_byte = usize::MAX;
    let mut max_byte = 0usize;
    for g in selected.iter().filter(|g| g.path == best_path) {
        min_byte = min_byte.min(g.byte_start);
        max_byte = max_byte.max(g.byte_end);
    }

    let id = crate::file_id(&best_path).ok()?;
    let Entry::Text(file) = world.files.get(&id)? else {
        return None;
    };
    let source = file.source();
    let text = source.text();
    Some(SourceRange {
        path: best_path,
        start: byte_to_utf16(text, min_byte),
        end: byte_to_utf16(text, max_byte.max(min_byte)),
    })
}

pub(crate) fn next_char_end(text: &str, byte: usize, clamp_end: usize) -> usize {
    let b = byte.min(text.len());
    if !text.is_char_boundary(b) {
        return b.min(clamp_end);
    }
    let ch_len = text[b..].chars().next().map_or(0, char::len_utf8);
    (b + ch_len).min(clamp_end).max(b)
}

fn collect_glyph_boxes(
    world: &ProjectWorld,
    frame: &Frame,
    ts: Transform,
    out: &mut Vec<GlyphBox>,
) {
    for (pos, item) in frame.items() {
        let item_ts = ts.pre_concat(Transform::translate(pos.x, pos.y));
        match item {
            FrameItem::Group(group) => {
                collect_glyph_boxes(
                    world,
                    &group.frame,
                    item_ts.pre_concat(group.transform),
                    out,
                );
            }
            FrameItem::Text(text) => {
                let metrics = text.font.metrics();
                let ascender = metrics.ascender.at(text.size);
                let descender = metrics.descender.at(text.size);
                let raw_height = (ascender - descender).max(text.size);
                let top = -ascender.to_pt();
                let bottom = top + raw_height.to_pt();
                let mut ranges = GlyphRanges::new(world);
                let mut cursor_x = 0.0_f64;

                for (idx, glyph) in text.glyphs.iter().enumerate() {
                    let adv = glyph.x_advance.at(text.size).to_pt();
                    let span = glyph.span.0;
                    if let Some(id) = span.id()
                        && let rooted = id.get()
                        && matches!(rooted.root(), VirtualRoot::Project)
                        && let Some(Entry::Text(file)) = world.files.get(&id)
                        && let Some(range) = ranges.get(span)
                    {
                        let byte_start = (range.start + usize::from(glyph.span.1)).min(range.end);
                        let next_same_span_offset = text
                            .glyphs
                            .get(idx + 1)
                            .filter(|n| n.span.0 == span)
                            .map(|n| (range.start + usize::from(n.span.1)).min(range.end));
                        let byte_end = match next_same_span_offset {
                            Some(nb) if nb > byte_start => nb,
                            Some(_) => range.end,
                            None => next_char_end(file.source().text(), byte_start, range.end),
                        };
                        let (x_min, y_min, x_max, y_max) =
                            transformed_bbox(cursor_x, top, cursor_x + adv, bottom, item_ts);
                        out.push(GlyphBox {
                            x_min,
                            x_max,
                            y_min,
                            y_max,
                            path: rooted.vpath().get_without_slash().to_owned(),
                            byte_start,
                            byte_end,
                        });
                    }
                    cursor_x += adv;
                }
            }
            FrameItem::Shape(..)
            | FrameItem::Image(..)
            | FrameItem::Link(..)
            | FrameItem::Tag(..) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::{FileContents, FontEntry, LiveCompiler};

    fn compiler() -> LiveCompiler {
        let mut fonts = Vec::new();
        let mut data = Vec::new();
        for (i, bytes) in typst_assets::fonts().enumerate() {
            for entry in FontEntry::read(&format!("{i}.ttf"), bytes) {
                fonts.push(entry);
                data.push(bytes.to_vec());
            }
        }
        let mut c = LiveCompiler::new("main.typ", &fonts).unwrap();
        for (i, bytes) in data.into_iter().enumerate() {
            c.add_font(i, bytes).unwrap();
        }
        c
    }

    #[test]
    fn page_text_extracts_multipage_and_transformed_runs() {
        let mut c = compiler();
        c.write(
            "main.typ",
            FileContents::Text(
                "= First Heading\n\n#box(inset: 8pt)[Grouped phrase]\n\n#rotate(90deg)[Turned]\n\n#scale(x: -100%)[Mirrored]\n\n#scale(x: 150%, y: 75%)[#rotate(30deg)[Sheared]]\n\n#pagebreak()\n\nSecond page text\n"
                    .into(),
            ),
        );
        let compiled = c.compile();
        assert!(compiled.ok, "{:?}", compiled.problems);
        assert_eq!(compiled.pages.len(), 2);

        let page0 = c.page_text(0);
        assert!(page0.iter().any(|r| r.text.contains("First")));
        assert!(page0.iter().any(|r| r.text.contains("Grouped")));

        let turned = page0.iter().find(|r| r.text.contains("Turned")).unwrap();
        assert!(
            turned.transform[1].abs() > 0.9 && turned.transform[2].abs() > 0.9,
            "expected 90deg rotation matrix, got {:?}",
            turned.transform
        );

        let mirrored = page0.iter().find(|r| r.text.contains("Mirrored")).unwrap();
        let det_mirror = mirrored.transform[0] * mirrored.transform[3]
            - mirrored.transform[1] * mirrored.transform[2];
        assert!(
            det_mirror < -0.5,
            "expected reflection with negative determinant, got {:?} (det={det_mirror})",
            mirrored.transform
        );

        let sheared = page0.iter().find(|r| r.text.contains("Sheared")).unwrap();
        let [a, b, cx, d] = sheared.transform;
        // Non-uniform scale followed by rotation produces non-orthogonal basis vectors (a*cx + b*d != 0).
        let dot = a * cx + b * d;
        assert!(
            dot.abs() > 0.1,
            "expected sheared non-orthogonal affine matrix, got {:?} (dot={dot})",
            sheared.transform
        );

        for run in &page0 {
            assert!(run.width > 0.0, "run width should be positive: {run:?}");
            assert!(run.height > 0.0, "run height should be positive: {run:?}");
            assert!(run.size > 0.0, "run size should be positive: {run:?}");
            assert!(run.x.is_finite() && run.y.is_finite());
        }

        let page1 = c.page_text(1);
        assert!(page1.iter().any(|r| r.text.contains("Second")));
        assert!(c.page_text(99).is_empty());
    }

    #[test]
    fn source_at_and_preview_at_across_files_pages_and_astral_emoji() {
        let mut c = compiler();
        let main_src =
            "= Cover\n\nIntro 🦀🦀 alpha beta\n\n#pagebreak()\n\n#include \"chapters/tide.typ\"\n";
        let tide_src = "== High Tide\n\nCoastal kelp forests sway with the surge.\n";
        c.write("main.typ", FileContents::Text(main_src.into()));
        c.write("chapters/tide.typ", FileContents::Text(tide_src.into()));
        let compiled = c.compile();
        assert!(compiled.ok, "{:?}", compiled.problems);
        assert_eq!(compiled.pages.len(), 2);

        // Find "alpha" on page 0 and verify UTF-16 offset accounts for 2 astral emoji (4 UTF-16 units).
        let alpha_byte = main_src.find("alpha").unwrap();
        let alpha_utf16 = main_src[..alpha_byte].encode_utf16().count();
        assert_ne!(
            alpha_byte, alpha_utf16,
            "test must exercise UTF-8 != UTF-16"
        );

        let locs = c.preview_at("main.typ", alpha_utf16);
        assert!(!locs.is_empty());
        let (page, x, y) = locs[0];
        assert_eq!(page, 0);

        // Round-trip `source_at` at slightly inside the text run box (y + 4pt).
        let back = c
            .source_at(0, x + 2.0, y + 4.0)
            .expect("expected source_at hit");
        assert_eq!(back.0, "main.typ");
        assert!(
            back.1 >= alpha_utf16.saturating_sub(2) && back.1 <= alpha_utf16 + 6,
            "expected UTF-16 offset near {alpha_utf16}, got {}",
            back.1
        );

        // Now test included file on page 1.
        let kelp_byte = tide_src.find("kelp").unwrap();
        let kelp_utf16 = tide_src[..kelp_byte].encode_utf16().count();
        let tide_locs = c.preview_at("chapters/tide.typ", kelp_utf16);
        assert!(!tide_locs.is_empty());
        assert_eq!(tide_locs[0].0, 1);

        let tide_back = c
            .source_at(1, tide_locs[0].1 + 2.0, tide_locs[0].2 + 4.0)
            .expect("expected included file hit");
        assert_eq!(tide_back.0, "chapters/tide.typ");
        assert!(
            tide_back.1 >= kelp_utf16.saturating_sub(2) && tide_back.1 <= kelp_utf16 + 5,
            "expected UTF-16 offset near {kelp_utf16}, got {}",
            tide_back.1
        );

        // Unknown file returns empty.
        assert!(c.preview_at("missing.typ", 0).is_empty());
    }

    #[test]
    fn source_at_ignores_external_package_spans() {
        let mut c = compiler();
        c.add_package(
            "@preview/shells:0.1.0",
            vec![
                (
                    "typst.toml".into(),
                    b"[package]\nname = \"shells\"\nversion = \"0.1.0\"\nentrypoint = \"lib.typ\"\n"
                        .to_vec(),
                ),
                ("lib.typ".into(), b"#let banner = [PackageBannerText]".to_vec()),
            ],
        )
        .unwrap();
        c.write(
            "main.typ",
            FileContents::Text("#import \"@preview/shells:0.1.0\": banner\n#banner\n".into()),
        );
        let compiled = c.compile();
        assert!(compiled.ok, "{:?}", compiled.problems);

        let runs = c.page_text(0);
        let banner_run = runs
            .iter()
            .find(|r| r.text.contains("PackageBannerText"))
            .expect("expected package text run");

        // Clicking directly on text emitted from the external package must not return a package path.
        let hit = c.source_at(
            0,
            banner_run.x + banner_run.width * 0.5,
            banner_run.y + banner_run.height * 0.5,
        );
        assert!(
            hit.is_none(),
            "external package span should be ignored, got {hit:?}"
        );
    }

    #[test]
    fn range_rects_and_source_range_at_roundtrip_single_and_multiline() {
        let mut c = compiler();
        let src = "#set page(width: 240pt, margin: 20pt)\n\n🦀 Alpha bravo charlie delta echo foxtrot golf hotel india juliett.\n\nSecond line phrase here.\n";
        c.write("main.typ", FileContents::Text(src.into()));
        let compiled = c.compile();
        assert!(compiled.ok, "{:?}", compiled.problems);

        // Single-word range on line 1 (after astral emoji).
        let word = "bravo";
        let start_b = src.find(word).unwrap();
        let start_u16 = src[..start_b].encode_utf16().count();
        let end_u16 = src[..start_b + word.len()].encode_utf16().count();

        let word_rects = c.range_rects("main.typ", start_u16, end_u16);
        assert_eq!(
            word_rects.len(),
            1,
            "expected 1 merged rect: {word_rects:?}"
        );
        let r = &word_rects[0];
        assert_eq!(r.page, 0);
        assert!(r.width > 10.0 && r.height > 5.0);

        // Drag across the word (both forward and reversed order).
        let forward = c
            .source_range_at(
                0,
                r.x + 1.0,
                r.y + r.height * 0.5,
                r.x + r.width - 1.0,
                r.y + r.height * 0.5,
            )
            .expect("expected forward source range");
        assert_eq!(forward.path, "main.typ");
        assert!(
            forward.start <= start_u16 + 1 && forward.end >= end_u16 - 1,
            "{forward:?} vs {start_u16}..{end_u16}"
        );

        let reverse = c
            .source_range_at(
                0,
                r.x + r.width - 1.0,
                r.y + r.height * 0.5,
                r.x + 1.0,
                r.y + r.height * 0.5,
            )
            .expect("expected reverse source range");
        assert_eq!(reverse, forward);

        // Multi-line range spanning wrapped paragraph.
        let para_start_b = src.find("Alpha").unwrap();
        let para_end_b = src.find("juliett").unwrap() + "juliett".len();
        let para_u16_s = src[..para_start_b].encode_utf16().count();
        let para_u16_e = src[..para_end_b].encode_utf16().count();
        let para_rects = c.range_rects("main.typ", para_u16_s, para_u16_e);
        assert!(
            para_rects.len() >= 2,
            "narrow page should wrap into >=2 line rects, got {para_rects:?}"
        );
        // Zero-width caret anchor still yields a slim box.
        let caret = c.range_rects("main.typ", start_u16, start_u16);
        assert_eq!(caret.len(), 1);
        assert!(caret[0].width > 0.0);

        // Multi-line selection from Alpha to Second line.
        let last_start_b = src.find("phrase").unwrap();
        let last_u16_s = src[..last_start_b].encode_utf16().count();
        let last_u16_e = src[..last_start_b + "phrase".len()].encode_utf16().count();
        let last_rect = &c.range_rects("main.typ", last_u16_s, last_u16_e)[0];
        let span = c
            .source_range_at(
                0,
                para_rects[0].x + 1.0,
                para_rects[0].y + para_rects[0].height * 0.5,
                last_rect.x + last_rect.width - 1.0,
                last_rect.y + last_rect.height * 0.5,
            )
            .expect("expected multiline selection");
        assert_eq!(span.path, "main.typ");
        assert!(span.start <= para_u16_s + 1, "{span:?}");
        assert!(span.end >= last_u16_e - 1, "{span:?}");
    }

    #[test]
    fn range_rects_covers_page_text_vertical_bounds_across_styles() {
        let mut c = compiler();
        let src = "\
#text(font: \"Libertinus Serif\", size: 11pt)[RegularWord _ItalicWord_]

#text(font: \"New Computer Modern\", size: 10pt)[Modernpqgy _ModItalicpqgy_]

#text(font: \"DejaVu Sans Mono\", size: 10pt)[Monopqgy]
";
        c.write("main.typ", FileContents::Text(src.into()));
        let compiled = c.compile();
        assert!(compiled.ok, "{:?}", compiled.problems);

        let runs = c.page_text(0);
        for needle in [
            "RegularWord",
            "ItalicWord",
            "Modernpqgy",
            "ModItalicpqgy",
            "Monopqgy",
        ] {
            let start_b = src.find(needle).unwrap();
            let start_u16 = src[..start_b].encode_utf16().count();
            let end_u16 = src[..start_b + needle.len()].encode_utf16().count();
            let rects = c.range_rects("main.typ", start_u16, end_u16);
            assert_eq!(rects.len(), 1, "expected 1 rect for {needle}: {rects:?}");
            let rect = &rects[0];
            let run = runs
                .iter()
                .find(|r| r.text.contains(needle))
                .unwrap_or_else(|| panic!("missing page_text run for {needle}: {runs:?}"));

            assert!(
                (rect.y - run.y).abs() < 1e-2,
                "{needle}: rect.y ({}) should match run.y ({})",
                rect.y,
                run.y
            );
            let rect_bottom = rect.y + rect.height;
            let run_bottom = run.y + run.height;
            assert!(
                rect_bottom >= run_bottom + 0.4,
                "{needle}: rect bottom ({rect_bottom}) should clear run bottom ({run_bottom}) below baseline"
            );
            assert!(
                rect_bottom <= run_bottom + 3.0,
                "{needle}: rect bottom ({rect_bottom}) should stay tight relative to run bottom ({run_bottom})"
            );
        }
    }

    /// The run index must follow every edit: a compiler that has answered
    /// before gives the same places as one that has not.
    #[test]
    fn range_rects_follow_edits_like_a_fresh_compiler() {
        let texts = [
            "= One\n\nAlpha *beta* gamma.\n#include \"part.typ\"\n#pagebreak()\nDelta $x + y$ end.",
            "Intro words first.\n\n= One\n\nAlpha *beta* gamma.\n#include \"part.typ\"\nDelta end.",
            "= One\n\nAlpha #broken(",
        ];
        let part = "From another file, *here*.";
        let mut used = compiler();
        used.write("part.typ", FileContents::Text(part.into()));
        for (n, text) in texts.iter().enumerate() {
            let places = |c: &LiveCompiler| -> Vec<_> {
                (0..text.len())
                    .map(|at| c.range_rects("main.typ", at, at + 6))
                    .chain((0..part.len()).map(|at| c.range_rects("part.typ", at, at + 6)))
                    .collect()
            };
            // The files are newer than the layout until the next compile.
            let mut fresh = compiler();
            fresh.write("part.typ", FileContents::Text(part.into()));
            if n > 0 {
                fresh.write("main.typ", FileContents::Text(texts[n - 1].into()));
                fresh.compile();
            }
            fresh.write("main.typ", FileContents::Text((*text).into()));
            used.write("main.typ", FileContents::Text((*text).into()));
            assert_eq!(places(&used), places(&fresh), "written, text {n}");
            // A question between write and compile must not outlive the compile.
            let mut compiled = compiler();
            compiled.write("part.typ", FileContents::Text(part.into()));
            for earlier in &texts[..=n] {
                compiled.write("main.typ", FileContents::Text((*earlier).into()));
                compiled.compile();
            }
            used.compile();
            let after = places(&used);
            assert_eq!(after, places(&compiled), "compiled, text {n}");
            assert!(after.iter().any(|rects| !rects.is_empty()));
        }
    }

    #[test]
    fn utf16_offsets_give_the_start_of_their_character() {
        let text = "aß\n🎉x\r\n\n𝒳";
        let source = typst::syntax::Source::detached(text);
        let mut at = 0;
        for (byte, ch) in text.char_indices() {
            for unit in 0..ch.len_utf16() {
                assert_eq!(super::utf16_to_byte(&source, at + unit), byte);
            }
            at += ch.len_utf16();
        }
        assert_eq!(super::utf16_to_byte(&source, at), text.len());
        assert_eq!(super::utf16_to_byte(&source, at + 9), text.len());
    }
}
