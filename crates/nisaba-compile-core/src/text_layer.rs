//! Text layer extraction and bidirectional source ↔ preview coordinate mapping.

use typst::WorldExt;
use typst::layout::{Abs, Frame, FrameItem, Point, Transform};
use typst::syntax::{FileId, Span, VirtualRoot};
use typst::visualize::Geometry;
use typst_layout::PagedDocument;

use crate::{Entry, ProjectWorld};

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

/// Converts a UTF-16 code-unit offset in `text` to a UTF-8 byte offset.
pub(crate) fn utf16_to_byte(text: &str, utf16: usize) -> usize {
    let mut u16_count = 0usize;
    for (byte_idx, ch) in text.char_indices() {
        let next = u16_count + ch.len_utf16();
        if utf16 < next {
            return byte_idx;
        }
        u16_count = next;
    }
    text.len()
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
fn resolve_project_span(
    world: &ProjectWorld,
    span: Span,
    span_offset: usize,
) -> Option<(String, usize)> {
    let id = span.id()?;
    let rooted = id.get();
    if !matches!(rooted.root(), VirtualRoot::Project) {
        return None;
    }
    let Entry::Text(source, _) = world.files.get(&id)? else {
        return None;
    };
    let range = world.range(span)?;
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
    let Some(Entry::Text(source, _)) = world.files.get(&target_id) else {
        return Vec::new();
    };
    let Some(document) = document else {
        return Vec::new();
    };

    let byte_offset = utf16_to_byte(source.text(), utf16_offset);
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
                let mut cursor_x = 0.0_f64;
                let mut best_in_run: Option<(usize, usize, usize, f64)> = None;

                for glyph in &text.glyphs {
                    let adv = glyph.x_advance.at(text.size).to_pt();
                    let span = glyph.span.0;
                    if span.id() == Some(target_id)
                        && let Some(range) = world.range(span)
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
                    && let Some(range) = world.range(*span)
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
}
