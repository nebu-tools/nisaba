//! Annotated PDF and self-contained rendered review PDF export.
//!
//! - **Mode A** ([`crate::LiveCompiler::pdf_with_annotations`]) injects native
//!   ISO-32000 `/Highlight`, `/Popup`, and `/Text` annotations onto the exact
//!   page coordinates returned by [`crate::LiveCompiler::range_rects`].
//! - **Mode B** ([`crate::LiveCompiler::pdf_rendered_review`]) overlays
//!   zero-layout-shift translucent highlights, numbered `[N]` badges, and
//!   tracked-change tints/strikethroughs directly into the PDF content stream,
//!   optionally keeps the native annotations, and appends a Typst-typeset
//!   "Review Summary & Comments" appendix so both humans and LLMs see every
//!   note without parsing PDF `/Annot` metadata.

use std::collections::BTreeMap;
use std::fmt::Write as _;

use lopdf::content::{Content, Operation};
use lopdf::{Dictionary, Document, Object, ObjectId, Stream, StringFormat};
use serde::{Deserialize, Serialize};

use crate::text_layer::PageRect;
use crate::{FileContents, LiveCompiler, PdfKind};

/// One message inside a comment thread exported to PDF.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PdfCommentMessage {
    pub author: String,
    pub time_iso: String,
    pub body: String,
}

/// One review comment anchored to a UTF-16 source range.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PdfComment {
    pub id: String,
    pub path: String,
    pub start_utf16: usize,
    pub end_utf16: usize,
    pub quote: String,
    pub author: String,
    pub resolved: bool,
    pub messages: Vec<PdfCommentMessage>,
}

/// One tracked suggestion (`"ins"` or `"del"`) anchored to a UTF-16 source range.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PdfSuggestion {
    pub id: String,
    /// `"ins"` or `"del"`.
    pub kind: String,
    pub path: String,
    pub start_utf16: usize,
    pub end_utf16: usize,
    pub author: String,
    pub text: String,
}

struct PageBox {
    x0: f64,
    y0: f64,
    height: f64,
    width: f64,
}

fn ensure_non_archival(kind: PdfKind) -> Result<(), String> {
    if matches!(kind, PdfKind::A2b) {
        return Err(
            "annotated and rendered review PDF exports are not compatible with PDF/A-2b".into(),
        );
    }
    Ok(())
}

/// Exports the compiled PDF with native ISO-32000 `/Highlight` and linked `/Text`
/// popup annotations injected for each comment.
pub(crate) fn pdf_with_annotations(
    compiler: &LiveCompiler,
    kind: PdfKind,
    comments: &[PdfComment],
) -> Result<Vec<u8>, String> {
    ensure_non_archival(kind)?;
    let base = compiler.pdf(kind)?;
    if comments.is_empty() {
        return Ok(base);
    }

    let comment_rects: Vec<Vec<PageRect>> = comments
        .iter()
        .map(|c| compiler.range_rects(&c.path, c.start_utf16, c.end_utf16))
        .collect();

    let mut doc = Document::load_mem(&base).map_err(|e| format!("failed to parse PDF: {e}"))?;
    let pages = doc.get_pages();
    inject_native_annotations(&mut doc, &pages, comments, &comment_rects);
    save_pdf(&mut doc)
}

/// Exports a self-contained rendered review PDF with visual highlights,
/// numbered comment badges, tracked-change tints/strikethroughs, an optional
/// set of native PDF annotations, and a Typst-typeset summary appendix.
pub(crate) fn pdf_rendered_review(
    compiler: &LiveCompiler,
    kind: PdfKind,
    comments: &[PdfComment],
    suggestions: &[PdfSuggestion],
    include_annotations: bool,
) -> Result<Vec<u8>, String> {
    ensure_non_archival(kind)?;
    let base = compiler.pdf(kind)?;
    if comments.is_empty() && suggestions.is_empty() {
        return Ok(base);
    }

    let comment_rects: Vec<Vec<PageRect>> = comments
        .iter()
        .map(|c| compiler.range_rects(&c.path, c.start_utf16, c.end_utf16))
        .collect();
    let suggestion_rects: Vec<Vec<PageRect>> = suggestions
        .iter()
        .map(|s| compiler.range_rects(&s.path, s.start_utf16, s.end_utf16))
        .collect();

    let mut doc = Document::load_mem(&base).map_err(|e| format!("failed to parse PDF: {e}"))?;
    let pages = doc.get_pages();

    if include_annotations && !comments.is_empty() {
        inject_native_annotations(&mut doc, &pages, comments, &comment_rects);
    }

    inject_visual_overlays(
        &mut doc,
        &pages,
        comments,
        &comment_rects,
        suggestions,
        &suggestion_rects,
    );

    let placed: Vec<bool> = comment_rects.iter().map(|r| !r.is_empty()).collect();

    let appendix_bytes = build_appendix_pdf(compiler, comments, suggestions, &placed)?;
    let mut appendix_doc = Document::load_mem(&appendix_bytes)
        .map_err(|e| format!("failed to parse review appendix PDF: {e}"))?;
    append_pdf_pages(&mut doc, &mut appendix_doc)?;

    save_pdf(&mut doc)
}

fn save_pdf(doc: &mut Document) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    doc.save_to(&mut out)
        .map_err(|e| format!("failed to save PDF: {e}"))?;
    Ok(out)
}

fn pdf_string(text: &str) -> Object {
    if text.is_ascii() {
        Object::String(text.as_bytes().to_vec(), StringFormat::Literal)
    } else {
        let mut bytes = Vec::with_capacity(2 + text.len() * 2);
        bytes.extend_from_slice(&[0xFE, 0xFF]);
        for unit in text.encode_utf16() {
            bytes.extend_from_slice(&unit.to_be_bytes());
        }
        Object::String(bytes, StringFormat::Hexadecimal)
    }
}

fn format_comment_contents(comment: &PdfComment) -> String {
    let mut out = String::new();
    if comment.resolved {
        out.push_str("[Resolved]\n");
    }
    if !comment.quote.trim().is_empty() {
        let _ = writeln!(out, "\"{}\"", comment.quote.trim());
    }
    for msg in &comment.messages {
        if !out.is_empty() {
            out.push('\n');
        }
        if msg.time_iso.is_empty() {
            let _ = write!(out, "{}: {}", msg.author, msg.body);
        } else {
            let _ = write!(out, "{} ({}): {}", msg.author, msg.time_iso, msg.body);
        }
    }
    if out.is_empty() {
        let _ = write!(out, "Comment by {}", comment.author);
    }
    out
}

fn page_box(doc: &Document, page_id: ObjectId) -> PageBox {
    let default_box = PageBox {
        x0: 0.0,
        y0: 0.0,
        width: 595.28,
        height: 841.89,
    };
    let mut current = Some(page_id);
    while let Some(id) = current {
        let Ok(dict) = doc.get_dictionary(id) else {
            break;
        };
        if let Ok(obj) = dict.get(b"MediaBox")
            && let Ok(arr) = resolve_array(doc, obj)
            && arr.len() >= 4
            && let (Some(x0), Some(y0), Some(x1), Some(y1)) = (
                obj_to_f64(&arr[0]),
                obj_to_f64(&arr[1]),
                obj_to_f64(&arr[2]),
                obj_to_f64(&arr[3]),
            )
        {
            return PageBox {
                x0,
                y0,
                width: (x1 - x0).abs().max(1.0),
                height: (y1 - y0).abs().max(1.0),
            };
        }
        current = dict.get(b"Parent").ok().and_then(|o| o.as_reference().ok());
    }
    default_box
}

fn resolve_array<'a>(doc: &'a Document, obj: &'a Object) -> Result<&'a [Object], ()> {
    match obj {
        Object::Array(arr) => Ok(arr.as_slice()),
        Object::Reference(id) => doc
            .get_object(*id)
            .ok()
            .and_then(|o| o.as_array().ok())
            .map(Vec::as_slice)
            .ok_or(()),
        _ => Err(()),
    }
}

#[expect(
    clippy::cast_precision_loss,
    reason = "PDF integer box coordinates are small"
)]
fn obj_to_f64(obj: &Object) -> Option<f64> {
    match obj {
        Object::Real(v) => Some(*v),
        Object::Integer(v) => Some(*v as f64),
        _ => None,
    }
}

fn to_pdf_rect(pb: &PageBox, r: &PageRect) -> [f64; 4] {
    let x1 = pb.x0 + f64::from(r.x);
    let x2 = pb.x0 + f64::from(r.x) + f64::from(r.width);
    let y_top = pb.y0 + pb.height - f64::from(r.y);
    let y_bot = pb.y0 + pb.height - (f64::from(r.y) + f64::from(r.height));
    [x1, y_bot, x2, y_top]
}

struct AnnotCtx<'a> {
    page_id: ObjectId,
    pb: &'a PageBox,
    comment: &'a PdfComment,
    contents: &'a str,
    color: &'a [Object],
}

fn build_highlight_and_popup(
    doc: &mut Document,
    ctx: &AnnotCtx<'_>,
    page_rects: &[PageRect],
    page_num: u32,
) -> (ObjectId, [f64; 4], Vec<Object>) {
    let mut quad_points: Vec<Object> = Vec::with_capacity(page_rects.len() * 8);
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    let mut first_pdf_rect = [0.0_f64; 4];

    for (ri, r) in page_rects.iter().enumerate() {
        let [x1, y_bot, x2, y_top] = to_pdf_rect(ctx.pb, r);
        if ri == 0 {
            first_pdf_rect = [x1, y_bot, x2, y_top];
        }
        min_x = min_x.min(x1);
        min_y = min_y.min(y_bot);
        max_x = max_x.max(x2);
        max_y = max_y.max(y_top);
        // ISO 32000-1 §12.5.6.10 QuadPoints order: UL, UR, LL, LR.
        quad_points.extend([
            Object::Real(x1),
            Object::Real(y_top),
            Object::Real(x2),
            Object::Real(y_top),
            Object::Real(x1),
            Object::Real(y_bot),
            Object::Real(x2),
            Object::Real(y_bot),
        ]);
    }

    let highlight_id = doc.new_object_id();
    let popup_id = doc.new_object_id();

    let mut highlight = Dictionary::new();
    highlight.set("Type", Object::Name(b"Annot".to_vec()));
    highlight.set("Subtype", Object::Name(b"Highlight".to_vec()));
    highlight.set(
        "Rect",
        Object::Array(vec![
            Object::Real(min_x),
            Object::Real(min_y),
            Object::Real(max_x),
            Object::Real(max_y),
        ]),
    );
    highlight.set("QuadPoints", Object::Array(quad_points));
    highlight.set("C", Object::Array(ctx.color.to_vec()));
    highlight.set("T", pdf_string(&ctx.comment.author));
    highlight.set("Contents", pdf_string(ctx.contents));
    highlight.set(
        "NM",
        pdf_string(&format!("nisaba-comment-{}-p{page_num}", ctx.comment.id)),
    );
    highlight.set("F", Object::Integer(4));
    highlight.set("P", Object::Reference(ctx.page_id));
    highlight.set("Popup", Object::Reference(popup_id));
    doc.objects
        .insert(highlight_id, Object::Dictionary(highlight));

    let popup_x = (ctx.pb.x0 + ctx.pb.width - 200.0).max(ctx.pb.x0 + 8.0);
    let popup_y_top = first_pdf_rect[3].min(ctx.pb.y0 + ctx.pb.height - 8.0);
    let popup_y_bot = (popup_y_top - 120.0).max(ctx.pb.y0 + 8.0);
    let mut popup = Dictionary::new();
    popup.set("Type", Object::Name(b"Annot".to_vec()));
    popup.set("Subtype", Object::Name(b"Popup".to_vec()));
    popup.set(
        "Rect",
        Object::Array(vec![
            Object::Real(popup_x),
            Object::Real(popup_y_bot),
            Object::Real(popup_x + 190.0),
            Object::Real(popup_y_top),
        ]),
    );
    popup.set("Open", Object::Boolean(false));
    popup.set("Parent", Object::Reference(highlight_id));
    doc.objects.insert(popup_id, Object::Dictionary(popup));

    (
        highlight_id,
        first_pdf_rect,
        vec![Object::Reference(highlight_id), Object::Reference(popup_id)],
    )
}

fn build_text_note_annot(
    doc: &mut Document,
    ctx: &AnnotCtx<'_>,
    highlight_id: ObjectId,
    anchor: [f64; 4],
) -> Object {
    let note_size = 16.0_f64;
    let note_x = (anchor[2] + 2.0).min(ctx.pb.x0 + ctx.pb.width - note_size - 2.0);
    let note_y_top = anchor[3].min(ctx.pb.y0 + ctx.pb.height - 2.0);
    let mut text_annot = Dictionary::new();
    text_annot.set("Type", Object::Name(b"Annot".to_vec()));
    text_annot.set("Subtype", Object::Name(b"Text".to_vec()));
    text_annot.set(
        "Rect",
        Object::Array(vec![
            Object::Real(note_x),
            Object::Real((note_y_top - note_size).max(ctx.pb.y0)),
            Object::Real(note_x + note_size),
            Object::Real(note_y_top),
        ]),
    );
    text_annot.set("Name", Object::Name(b"Comment".to_vec()));
    text_annot.set("C", Object::Array(ctx.color.to_vec()));
    text_annot.set("T", pdf_string(&ctx.comment.author));
    text_annot.set("Contents", pdf_string(ctx.contents));
    text_annot.set("NM", pdf_string(&format!("nisaba-note-{}", ctx.comment.id)));
    text_annot.set("F", Object::Integer(4));
    text_annot.set("P", Object::Reference(ctx.page_id));
    text_annot.set("IRT", Object::Reference(highlight_id));
    text_annot.set("RT", Object::Name(b"Group".to_vec()));
    Object::Reference(doc.add_object(Object::Dictionary(text_annot)))
}

fn inject_native_annotations(
    doc: &mut Document,
    pages: &BTreeMap<u32, ObjectId>,
    comments: &[PdfComment],
    comment_rects: &[Vec<PageRect>],
) {
    for (comment, rects) in comments.iter().zip(comment_rects.iter()) {
        if rects.is_empty() {
            continue;
        }
        let mut by_page: BTreeMap<usize, Vec<PageRect>> = BTreeMap::new();
        for rect in rects {
            by_page.entry(rect.page).or_default().push(rect.clone());
        }

        let contents = format_comment_contents(comment);
        let color: Vec<Object> = if comment.resolved {
            // Verdigris soft #D3EEEA
            vec![0.827_f64.into(), 0.933_f64.into(), 0.918_f64.into()]
        } else {
            // Barley comment highlight #FBD96B
            vec![0.984_f64.into(), 0.851_f64.into(), 0.420_f64.into()]
        };

        let mut is_first_page = true;
        for (page_idx, page_rects) in by_page {
            let Ok(page_num) = u32::try_from(page_idx + 1) else {
                continue;
            };
            let Some(&page_id) = pages.get(&page_num) else {
                continue;
            };
            let pb = page_box(doc, page_id);
            let ctx = AnnotCtx {
                page_id,
                pb: &pb,
                comment,
                contents: &contents,
                color: &color,
            };
            let (highlight_id, first_pdf_rect, mut to_add) =
                build_highlight_and_popup(doc, &ctx, &page_rects, page_num);
            if is_first_page {
                is_first_page = false;
                to_add.push(build_text_note_annot(
                    doc,
                    &ctx,
                    highlight_id,
                    first_pdf_rect,
                ));
            }
            append_page_annots(doc, page_id, to_add);
        }
    }
}

fn append_page_annots(doc: &mut Document, page_id: ObjectId, new_annots: Vec<Object>) {
    let existing_ref = doc
        .get_dictionary(page_id)
        .ok()
        .and_then(|d| d.get(b"Annots").ok())
        .and_then(|o| o.as_reference().ok());

    if let Some(arr_id) = existing_ref {
        if let Ok(Object::Array(arr)) = doc.get_object_mut(arr_id) {
            arr.extend(new_annots);
        }
        return;
    }

    if let Ok(page_dict) = doc.get_dictionary_mut(page_id) {
        if let Ok(Object::Array(arr)) = page_dict.get_mut(b"Annots") {
            arr.extend(new_annots);
        } else {
            page_dict.set("Annots", Object::Array(new_annots));
        }
    }
}

fn ensure_overlay_resources(doc: &mut Document, page_id: ObjectId) {
    let gs_hl_id = doc.add_object(Object::Dictionary(Dictionary::from_iter([
        ("Type", Object::Name(b"ExtGState".to_vec())),
        ("ca", Object::Real(0.28)),
        ("CA", Object::Real(0.85)),
    ])));
    let gs_badge_id = doc.add_object(Object::Dictionary(Dictionary::from_iter([
        ("Type", Object::Name(b"ExtGState".to_vec())),
        ("ca", Object::Real(1.0)),
        ("CA", Object::Real(1.0)),
    ])));
    let font_id = doc.add_object(Object::Dictionary(Dictionary::from_iter([
        ("Type", Object::Name(b"Font".to_vec())),
        ("Subtype", Object::Name(b"Type1".to_vec())),
        ("BaseFont", Object::Name(b"Helvetica-Bold".to_vec())),
        ("Encoding", Object::Name(b"WinAnsiEncoding".to_vec())),
    ])));

    let res_ref = doc
        .get_dictionary(page_id)
        .ok()
        .and_then(|d| d.get(b"Resources").ok())
        .and_then(|o| o.as_reference().ok());

    let res_id = if let Some(id) = res_ref {
        id
    } else {
        let existing_res = doc
            .get_dictionary(page_id)
            .ok()
            .and_then(|d| d.get(b"Resources").ok())
            .cloned()
            .unwrap_or_else(|| Object::Dictionary(Dictionary::new()));
        let id = doc.add_object(existing_res);
        if let Ok(page_dict) = doc.get_dictionary_mut(page_id) {
            page_dict.set("Resources", Object::Reference(id));
        }
        id
    };

    let mut gs_ref_to_update = None;
    let mut font_ref_to_update = None;
    if let Ok(res_dict) = doc.get_dictionary_mut(res_id) {
        match res_dict.get_mut(b"ExtGState") {
            Ok(Object::Dictionary(gs)) => {
                gs.set("NisabaHL", Object::Reference(gs_hl_id));
                gs.set("NisabaBadge", Object::Reference(gs_badge_id));
            }
            Ok(Object::Reference(id)) => {
                gs_ref_to_update = Some(*id);
            }
            _ => {
                let mut gs = Dictionary::new();
                gs.set("NisabaHL", Object::Reference(gs_hl_id));
                gs.set("NisabaBadge", Object::Reference(gs_badge_id));
                res_dict.set("ExtGState", Object::Dictionary(gs));
            }
        }
        match res_dict.get_mut(b"Font") {
            Ok(Object::Dictionary(fonts)) => {
                fonts.set("NisabaHelvB", Object::Reference(font_id));
            }
            Ok(Object::Reference(id)) => {
                font_ref_to_update = Some(*id);
            }
            _ => {
                let mut fonts = Dictionary::new();
                fonts.set("NisabaHelvB", Object::Reference(font_id));
                res_dict.set("Font", Object::Dictionary(fonts));
            }
        }
    }

    if let Some(id) = gs_ref_to_update
        && let Ok(gs) = doc.get_dictionary_mut(id)
    {
        gs.set("NisabaHL", Object::Reference(gs_hl_id));
        gs.set("NisabaBadge", Object::Reference(gs_badge_id));
    }
    if let Some(id) = font_ref_to_update
        && let Ok(fonts) = doc.get_dictionary_mut(id)
    {
        fonts.set("NisabaHelvB", Object::Reference(font_id));
    }
}

fn wrap_page_content_and_append(
    doc: &mut Document,
    page_id: ObjectId,
    overlay_ops: Vec<Operation>,
) {
    let Ok(overlay_bytes) = Content {
        operations: overlay_ops,
    }
    .encode() else {
        return;
    };

    let q_id = doc.add_object(Stream::new(Dictionary::new(), b"q\n".to_vec()));
    let mut tail = b"\nQ\n".to_vec();
    tail.extend_from_slice(&overlay_bytes);
    let tail_id = doc.add_object(Stream::new(Dictionary::new(), tail));

    let existing_contents = doc.get_page_contents(page_id);
    let mut arr = Vec::with_capacity(existing_contents.len() + 2);
    arr.push(Object::Reference(q_id));
    for cid in existing_contents {
        arr.push(Object::Reference(cid));
    }
    arr.push(Object::Reference(tail_id));

    if let Ok(page_dict) = doc.get_dictionary_mut(page_id) {
        page_dict.set("Contents", Object::Array(arr));
    }
}

fn push_comment_overlay_ops(
    ops: &mut Vec<Operation>,
    pb: &PageBox,
    pdf_rect: [f64; 4],
    color: (f64, f64, f64),
    underline_color: (f64, f64, f64),
    badge: Option<(usize, (f64, f64, f64))>,
) {
    let [x1, y_bot, x2, y_top] = pdf_rect;
    let width = (x2 - x1).max(1.5);
    let height = (y_top - y_bot).max(1.0);
    let line_y = y_bot + 0.5;
    ops.extend([
        Operation::new("q", vec![]),
        Operation::new("gs", vec![Object::Name(b"NisabaHL".to_vec())]),
        Operation::new(
            "rg",
            vec![
                Object::Real(color.0),
                Object::Real(color.1),
                Object::Real(color.2),
            ],
        ),
        Operation::new(
            "re",
            vec![
                Object::Real(x1),
                Object::Real(y_bot),
                Object::Real(width),
                Object::Real(height),
            ],
        ),
        Operation::new("f", vec![]),
        Operation::new(
            "RG",
            vec![
                Object::Real(underline_color.0),
                Object::Real(underline_color.1),
                Object::Real(underline_color.2),
            ],
        ),
        Operation::new("w", vec![Object::Real(0.9)]),
        Operation::new("m", vec![Object::Real(x1), Object::Real(line_y)]),
        Operation::new("l", vec![Object::Real(x1 + width), Object::Real(line_y)]),
        Operation::new("S", vec![]),
        Operation::new("Q", vec![]),
    ]);

    if let Some((number, badge_col)) = badge {
        let label = format!("{number}");
        #[expect(clippy::cast_precision_loss, reason = "badge label length is tiny")]
        let badge_w = (label.len() as f64 * 4.5 + 5.0).max(11.0);
        let badge_h = 9.5_f64;
        let bx = (x2 - 1.0).min(pb.x0 + pb.width - badge_w - 2.0);
        let by = (y_top - 2.0).min(pb.y0 + pb.height - badge_h - 2.0);
        ops.extend([
            Operation::new("q", vec![]),
            Operation::new("gs", vec![Object::Name(b"NisabaBadge".to_vec())]),
            Operation::new(
                "rg",
                vec![
                    Object::Real(badge_col.0),
                    Object::Real(badge_col.1),
                    Object::Real(badge_col.2),
                ],
            ),
            Operation::new(
                "re",
                vec![
                    Object::Real(bx),
                    Object::Real(by),
                    Object::Real(badge_w),
                    Object::Real(badge_h),
                ],
            ),
            Operation::new("f", vec![]),
            Operation::new("BT", vec![]),
            Operation::new(
                "rg",
                vec![Object::Real(1.0), Object::Real(1.0), Object::Real(1.0)],
            ),
            Operation::new(
                "Tf",
                vec![Object::Name(b"NisabaHelvB".to_vec()), Object::Real(6.5)],
            ),
            Operation::new("Td", vec![Object::Real(bx + 2.5), Object::Real(by + 2.4)]),
            Operation::new(
                "Tj",
                vec![Object::String(label.into_bytes(), StringFormat::Literal)],
            ),
            Operation::new("ET", vec![]),
            Operation::new("Q", vec![]),
        ]);
    }
}

fn push_suggestion_overlay_ops(ops: &mut Vec<Operation>, pdf_rect: [f64; 4], is_del: bool) {
    let [x1, y_bot, x2, y_top] = pdf_rect;
    let width = (x2 - x1).max(1.5);
    let height = (y_top - y_bot).max(1.0);
    let (fr, fg, fb) = if is_del {
        // Manuscript deletion pigment #9E2438
        (0.620_f64, 0.141_f64, 0.220_f64)
    } else {
        // Manuscript insertion verdigris #0B5F5A
        (0.043_f64, 0.373_f64, 0.353_f64)
    };
    let line_y = if is_del {
        f64::midpoint(y_bot, y_top)
    } else {
        y_bot + 0.5
    };
    ops.extend([
        Operation::new("q", vec![]),
        Operation::new("gs", vec![Object::Name(b"NisabaHL".to_vec())]),
        Operation::new(
            "rg",
            vec![Object::Real(fr), Object::Real(fg), Object::Real(fb)],
        ),
        Operation::new(
            "re",
            vec![
                Object::Real(x1),
                Object::Real(y_bot),
                Object::Real(width),
                Object::Real(height),
            ],
        ),
        Operation::new("f", vec![]),
        Operation::new(
            "RG",
            vec![Object::Real(fr), Object::Real(fg), Object::Real(fb)],
        ),
        Operation::new("w", vec![Object::Real(0.9)]),
        Operation::new("m", vec![Object::Real(x1), Object::Real(line_y)]),
        Operation::new("l", vec![Object::Real(x1 + width), Object::Real(line_y)]),
        Operation::new("S", vec![]),
        Operation::new("Q", vec![]),
    ]);
}

fn inject_visual_overlays(
    doc: &mut Document,
    pages: &BTreeMap<u32, ObjectId>,
    comments: &[PdfComment],
    comment_rects: &[Vec<PageRect>],
    suggestions: &[PdfSuggestion],
    suggestion_rects: &[Vec<PageRect>],
) {
    let mut page_ops: BTreeMap<usize, Vec<Operation>> = BTreeMap::new();

    for (idx, (comment, rects)) in comments.iter().zip(comment_rects.iter()).enumerate() {
        let color = if comment.resolved {
            // Verdigris soft #D3EEEA
            (0.827_f64, 0.933_f64, 0.918_f64)
        } else {
            // Comment highlight fill #FBD96B
            (0.984_f64, 0.851_f64, 0.420_f64)
        };
        let underline_color = if comment.resolved {
            // Verdigris #0B5F5A
            (0.043_f64, 0.373_f64, 0.353_f64)
        } else {
            // Barley underline #A87A0C
            (0.659_f64, 0.478_f64, 0.047_f64)
        };
        let badge_col = if comment.resolved {
            // Verdigris #0B5F5A (WCAG AA >7:1 with white text)
            (0.043_f64, 0.373_f64, 0.353_f64)
        } else {
            // Dark barley #735000 (WCAG AA >7:1 with white text)
            (0.451_f64, 0.314_f64, 0.0_f64)
        };
        let mut badge_drawn = false;
        for rect in rects {
            let Ok(page_num) = u32::try_from(rect.page + 1) else {
                continue;
            };
            let Some(&page_id) = pages.get(&page_num) else {
                continue;
            };
            let pb = page_box(doc, page_id);
            let badge = (!badge_drawn).then_some((idx + 1, badge_col));
            badge_drawn = true;
            push_comment_overlay_ops(
                page_ops.entry(rect.page).or_default(),
                &pb,
                to_pdf_rect(&pb, rect),
                color,
                underline_color,
                badge,
            );
        }
    }

    for (suggestion, rects) in suggestions.iter().zip(suggestion_rects.iter()) {
        let is_del = suggestion.kind.eq_ignore_ascii_case("del");
        for rect in rects {
            let Ok(page_num) = u32::try_from(rect.page + 1) else {
                continue;
            };
            let Some(&page_id) = pages.get(&page_num) else {
                continue;
            };
            let pb = page_box(doc, page_id);
            push_suggestion_overlay_ops(
                page_ops.entry(rect.page).or_default(),
                to_pdf_rect(&pb, rect),
                is_del,
            );
        }
    }

    for (page_idx, ops) in page_ops {
        let Ok(page_num) = u32::try_from(page_idx + 1) else {
            continue;
        };
        let Some(&page_id) = pages.get(&page_num) else {
            continue;
        };
        ensure_overlay_resources(doc, page_id);
        wrap_page_content_and_append(doc, page_id, ops);
    }
}

fn escape_typst_string(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 2);
    out.push('"');
    for ch in input.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\r' => {}
            '\n' => out.push_str("\\n"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn build_appendix_source(
    comments: &[PdfComment],
    suggestions: &[PdfSuggestion],
    placed: &[bool],
) -> String {
    let mut s = String::new();
    s.push_str(
        "#set page(paper: \"a4\", margin: 18mm)\n\
         #set text(lang: \"en\", size: 9.5pt)\n\
         #set par(leading: 0.6em)\n\
         = Review Summary\n\n",
    );

    let open_count = comments.iter().filter(|c| !c.resolved).count();
    let resolved_count = comments.len() - open_count;
    let _ = writeln!(
        s,
        "#text(fill: rgb(\"#475569\"))[{open_count} open comment(s), {resolved_count} resolved comment(s), {} suggested edit(s).]\n",
        suggestions.len()
    );

    if !comments.is_empty() {
        s.push_str("== Comments\n\n");
        for (idx, comment) in comments.iter().enumerate() {
            let num = idx + 1;
            let status = if comment.resolved { "Resolved" } else { "Open" };
            let is_placed = placed.get(idx).copied().unwrap_or(true);
            let accent = if comment.resolved {
                "#0B5F5A"
            } else {
                "#735000"
            };
            let stroke = if comment.resolved {
                "#0B5F5A"
            } else {
                "#A87A0C"
            };
            let bg = if comment.resolved {
                "#D3EEEA"
            } else {
                "#FBEBB8"
            };
            let path_esc = escape_typst_string(&comment.path);
            let author_esc = escape_typst_string(&comment.author);
            let status_esc = escape_typst_string(status);
            let unplaced_note = if is_placed {
                ""
            } else {
                " #text(weight: \"bold\", fill: rgb(\"#9E2438\"))[— Not on a page]"
            };
            let _ = writeln!(
                s,
                "#block(width: 100%, inset: 8pt, radius: 4pt, fill: rgb(\"{bg}\"), stroke: 0.6pt + rgb(\"{stroke}\"), below: 8pt)[",
            );
            let _ = writeln!(
                s,
                "  #text(weight: \"bold\", fill: rgb(\"{accent}\"))[\\[{num}\\] #({status_esc})] — #text(weight: \"bold\")[#({author_esc})] #text(fill: rgb(\"#475569\"))[(#({path_esc}))]{unplaced_note} #linebreak()"
            );
            if !comment.quote.trim().is_empty() {
                let quote_esc = escape_typst_string(comment.quote.trim());
                let _ = writeln!(
                    s,
                    "  #block(inset: (left: 6pt, top: 3pt, bottom: 3pt), stroke: (left: 2pt + rgb(\"{stroke}\")))[#emph[#({quote_esc})]]"
                );
            }
            for msg in &comment.messages {
                let ma = escape_typst_string(&msg.author);
                let mt = escape_typst_string(&msg.time_iso);
                let mb = escape_typst_string(&msg.body);
                if msg.time_iso.is_empty() {
                    let _ = writeln!(s, "  - #strong[#({ma})]: #({mb})");
                } else {
                    let _ = writeln!(
                        s,
                        "  - #strong[#({ma})] #text(size: 8pt, fill: rgb(\"#475569\"))[#({mt})]: #({mb})"
                    );
                }
            }
            s.push_str("]\n\n");
        }
    }

    if !suggestions.is_empty() {
        s.push_str("== Suggested Edits\n\n");
        let mut by_file: BTreeMap<&str, Vec<&PdfSuggestion>> = BTreeMap::new();
        for sugg in suggestions {
            by_file.entry(sugg.path.as_str()).or_default().push(sugg);
        }
        for (file, items) in by_file {
            let file_esc = escape_typst_string(file);
            let _ = writeln!(s, "=== #({file_esc})\n");
            for item in items {
                let is_del = item.kind.eq_ignore_ascii_case("del");
                let label = if is_del { "DELETE" } else { "INSERT" };
                let color = if is_del { "#9E2438" } else { "#0B5F5A" };
                let bg = if is_del { "#F9DFE2" } else { "#D3EEEA" };
                let author_esc = escape_typst_string(&item.author);
                let text_esc = escape_typst_string(&item.text);
                let _ = writeln!(
                    s,
                    "- #box(inset: (x: 3pt, y: 1pt), radius: 2pt, fill: rgb(\"{bg}\"))[#text(weight: \"bold\", fill: rgb(\"{color}\"))[{label}]] by #strong[#({author_esc})]: #({text_esc})"
                );
            }
            s.push('\n');
        }
    }

    s
}

fn build_appendix_pdf(
    compiler: &LiveCompiler,
    comments: &[PdfComment],
    suggestions: &[PdfSuggestion],
    placed: &[bool],
) -> Result<Vec<u8>, String> {
    let mut appendix_compiler = LiveCompiler::new("review.typ", &[])?;
    for font in compiler.world.fonts.iter().flatten() {
        appendix_compiler.extra_fonts.push(font.clone());
    }
    appendix_compiler.rebuild_fonts();
    if let Some(today) = compiler.world.today
        && let (Some(y), Some(m), Some(d)) = (today.year(), today.month(), today.day())
    {
        appendix_compiler.set_today(y, m, d);
    }
    appendix_compiler.write(
        "review.typ",
        FileContents::Text(build_appendix_source(comments, suggestions, placed)),
    );
    let status = appendix_compiler.compile();
    if !status.ok {
        let msgs = status
            .problems
            .iter()
            .map(|p| p.message.as_str())
            .collect::<Vec<_>>()
            .join("; ");
        return Err(format!("failed to compile review appendix: {msgs}"));
    }
    appendix_compiler.pdf(PdfKind::Plain)
}

fn append_pdf_pages(doc: &mut Document, appendix: &mut Document) -> Result<(), String> {
    let start_id = doc.max_id + 1;
    appendix.renumber_objects_with(start_id);
    let appendix_page_ids: Vec<ObjectId> = appendix.get_pages().into_values().collect();
    if appendix_page_ids.is_empty() {
        return Ok(());
    }

    // Find the main document's root /Pages object id.
    let catalog_id = doc
        .trailer
        .get(b"Root")
        .map_err(|e| format!("missing PDF Root: {e}"))?
        .as_reference()
        .map_err(|e| format!("invalid PDF Root: {e}"))?;
    let pages_id = doc
        .get_dictionary(catalog_id)
        .map_err(|e| format!("missing PDF Catalog: {e}"))?
        .get(b"Pages")
        .map_err(|e| format!("missing PDF Pages: {e}"))?
        .as_reference()
        .map_err(|e| format!("invalid PDF Pages: {e}"))?;

    // Merge all objects from appendix into doc.
    for (id, obj) in std::mem::take(&mut appendix.objects) {
        doc.objects.insert(id, obj);
    }
    doc.max_id = doc.max_id.max(appendix.max_id);

    // Reparent appendix pages and append them to the main /Pages /Kids array.
    for &pid in &appendix_page_ids {
        if let Ok(page_dict) = doc.get_dictionary_mut(pid) {
            page_dict.set("Parent", Object::Reference(pages_id));
        }
    }

    let pages_dict = doc
        .get_dictionary_mut(pages_id)
        .map_err(|e| format!("missing main Pages dictionary: {e}"))?;
    let mut kids = pages_dict
        .get(b"Kids")
        .ok()
        .and_then(|o| o.as_array().ok())
        .cloned()
        .unwrap_or_default();
    let appendix_count = i64::try_from(appendix_page_ids.len()).unwrap_or(0);
    let old_count = pages_dict
        .get(b"Count")
        .ok()
        .and_then(|o| o.as_i64().ok())
        .unwrap_or_else(|| i64::try_from(kids.len()).unwrap_or(0));
    for pid in appendix_page_ids {
        kids.push(Object::Reference(pid));
    }
    pages_dict.set("Kids", Object::Array(kids));
    pages_dict.set("Count", Object::Integer(old_count + appendix_count));

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::FontEntry;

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
        c.set_today(2026, 12, 23);
        c
    }

    fn utf16_range(src: &str, needle: &str) -> (usize, usize) {
        let start_b = src.find(needle).expect("needle present");
        let s = src[..start_b].encode_utf16().count();
        let e = src[..start_b + needle.len()].encode_utf16().count();
        (s, e)
    }

    #[test]
    fn pdf_with_annotations_injects_highlight_popup_and_text_annots() {
        let mut c = compiler();
        let src = "= Field Notes\n\nThe tide rises over coastal kelp beds every evening.\n";
        c.write("main.typ", FileContents::Text(src.into()));
        assert!(c.compile().ok);

        let (s, e) = utf16_range(src, "coastal kelp beds");
        let comments = vec![PdfComment {
            id: "c1".into(),
            path: "main.typ".into(),
            start_utf16: s,
            end_utf16: e,
            quote: "coastal kelp beds".into(),
            author: "Alice".into(),
            resolved: false,
            messages: vec![PdfCommentMessage {
                author: "Alice".into(),
                time_iso: "2026-12-23T01:00:00Z".into(),
                body: "Verify species name — naïve check.".into(),
            }],
        }];

        let bytes = c.pdf_with_annotations(PdfKind::Plain, &comments).unwrap();
        let doc = Document::load_mem(&bytes).expect("annotated PDF should parse");
        let page_id = *doc.get_pages().get(&1).unwrap();
        let page_dict = doc.get_dictionary(page_id).unwrap();
        let annots = page_dict.get(b"Annots").unwrap().as_array().unwrap();

        let mut saw_highlight = false;
        let mut saw_popup = false;
        let mut saw_text = false;
        for annot_ref in annots {
            let annot = doc
                .get_dictionary(annot_ref.as_reference().unwrap())
                .unwrap();
            match annot.get(b"Subtype").unwrap().as_name().unwrap() {
                b"Highlight" => {
                    saw_highlight = true;
                    let qp = annot.get(b"QuadPoints").unwrap().as_array().unwrap();
                    assert!(!qp.is_empty() && qp.len().is_multiple_of(8));
                    let rect = annot.get(b"Rect").unwrap().as_array().unwrap();
                    assert_eq!(rect.len(), 4);
                    assert!(annot.get(b"Popup").is_ok());
                    assert!(annot.get(b"Contents").is_ok());
                    let author = annot.get(b"T").unwrap().as_str().unwrap();
                    assert_eq!(author, b"Alice");
                }
                b"Popup" => {
                    saw_popup = true;
                    assert!(annot.get(b"Parent").is_ok());
                }
                b"Text" => {
                    saw_text = true;
                    assert!(annot.get(b"IRT").is_ok());
                }
                _ => {}
            }
        }
        assert!(
            saw_highlight && saw_popup && saw_text,
            "missing annotation subtypes"
        );
    }

    fn sample_comment(
        id: &str,
        path: &str,
        range: (usize, usize),
        quote: &str,
        author: &str,
        resolved: bool,
        body: &str,
    ) -> PdfComment {
        PdfComment {
            id: id.into(),
            path: path.into(),
            start_utf16: range.0,
            end_utf16: range.1,
            quote: quote.into(),
            author: author.into(),
            resolved,
            messages: vec![PdfCommentMessage {
                author: author.into(),
                time_iso: "2026-12-23T02:00:00Z".into(),
                body: body.into(),
            }],
        }
    }

    #[test]
    fn pdf_rendered_review_adds_overlays_and_summary_appendix() {
        let mut c = compiler();
        let src = "= Draft\n\nKeep the harbor clear and remove legacy moorings before winter.\n";
        c.write("main.typ", FileContents::Text(src.into()));
        assert!(c.compile().ok);

        let cr = utf16_range(src, "harbor clear");
        let (ds, de) = utf16_range(src, "legacy moorings");
        let (is, ie) = utf16_range(src, "before winter");

        let comments = vec![
            sample_comment(
                "c1",
                "main.typ",
                cr,
                "harbor clear",
                "Bob",
                false,
                "Add depth measurement here.",
            ),
            sample_comment(
                "c2",
                "main.typ",
                (0, 0),
                "done note",
                "Dana",
                true,
                "Looks settled.",
            ),
            sample_comment(
                "c3",
                "missing.typ",
                (0, 4),
                "unplaced",
                "Eve",
                false,
                "Orphaned remark.",
            ),
        ];
        let suggestions = vec![
            PdfSuggestion {
                id: "s1".into(),
                kind: "del".into(),
                path: "main.typ".into(),
                start_utf16: ds,
                end_utf16: de,
                author: "Carol".into(),
                text: "legacy moorings".into(),
            },
            PdfSuggestion {
                id: "s2".into(),
                kind: "ins".into(),
                path: "main.typ".into(),
                start_utf16: is,
                end_utf16: ie,
                author: "Carol".into(),
                text: "before autumn".into(),
            },
        ];

        let bytes = c
            .pdf_rendered_review(PdfKind::Plain, &comments, &suggestions, true)
            .unwrap();
        let doc = Document::load_mem(&bytes).expect("rendered review PDF should parse");
        let pages = doc.get_pages();
        assert_eq!(pages.len(), 2, "expected original page + review appendix");

        // Page 1 has injected visual overlay stream with manuscript pigment colors and native annotations.
        let p1_id = pages[&1];
        let p1_content = String::from_utf8_lossy(&doc.get_page_content(p1_id)).into_owned();
        for needle in [
            "/NisabaHL gs",
            "/NisabaHelvB",
            "0.451 0.314 0.0 rg",
            "0.043 0.373 0.353 rg",
            "0.984 0.851 0.42 rg",
            "0.659 0.478 0.047 RG",
            "0.62 0.141 0.22 rg",
        ] {
            assert!(
                p1_content.contains(needle),
                "missing `{needle}` in {p1_content}"
            );
        }
        assert!(doc.get_dictionary(p1_id).unwrap().get(b"Annots").is_ok());

        // Appendix page contains readable review summary text, structured headings, and unplaced label.
        let p2_text = doc.extract_text(&[2]).unwrap_or_default();
        for needle in [
            "Review Summary",
            "Comments",
            "Suggested Edits",
            "Add depth measurement",
            "Not on a page",
            "DELETE",
            "INSERT",
        ] {
            assert!(p2_text.contains(needle), "missing `{needle}` in: {p2_text}");
        }
    }

    #[test]
    fn appendix_source_uses_manuscript_palette_and_unplaced_label() {
        let comments = vec![
            PdfComment {
                id: "c1".into(),
                path: "main.typ".into(),
                start_utf16: 0,
                end_utf16: 5,
                quote: "harbor".into(),
                author: "Bob".into(),
                resolved: false,
                messages: vec![],
            },
            PdfComment {
                id: "c2".into(),
                path: "main.typ".into(),
                start_utf16: 6,
                end_utf16: 10,
                quote: "done".into(),
                author: "Dana".into(),
                resolved: true,
                messages: vec![],
            },
        ];
        let suggestions = vec![
            PdfSuggestion {
                id: "s1".into(),
                kind: "del".into(),
                path: "main.typ".into(),
                start_utf16: 0,
                end_utf16: 3,
                author: "Carol".into(),
                text: "old".into(),
            },
            PdfSuggestion {
                id: "s2".into(),
                kind: "ins".into(),
                path: "main.typ".into(),
                start_utf16: 4,
                end_utf16: 7,
                author: "Carol".into(),
                text: "new".into(),
            },
        ];

        let appendix_src = build_appendix_source(&comments, &suggestions, &[false, true]);
        assert!(appendix_src.contains("#set text(lang: \"en\""));
        assert!(appendix_src.contains("= Review Summary\n"));
        assert!(appendix_src.contains("== Comments\n"));
        assert!(appendix_src.contains("== Suggested Edits\n"));
        assert!(appendix_src.contains("#735000"));
        assert!(appendix_src.contains("#0B5F5A"));
        assert!(appendix_src.contains("#A87A0C"));
        assert!(appendix_src.contains("#FBEBB8"));
        assert!(appendix_src.contains("#D3EEEA"));
        assert!(appendix_src.contains("#9E2438"));
        assert!(appendix_src.contains("#F9DFE2"));
        assert!(appendix_src.contains("Not on a page"));
    }

    #[test]
    fn rejects_pdf_a2b_for_annotated_and_rendered_review_exports() {
        let mut c = compiler();
        c.write("main.typ", FileContents::Text("= Hello\n".into()));
        assert!(c.compile().ok);

        let err_ann = c
            .pdf_with_annotations(PdfKind::A2b, &[])
            .expect_err("annotated PDF/A-2b must fail");
        assert!(err_ann.contains("PDF/A-2b"), "{err_ann}");

        let err_rev = c
            .pdf_rendered_review(PdfKind::A2b, &[], &[], true)
            .expect_err("rendered review PDF/A-2b must fail");
        assert!(err_rev.contains("PDF/A-2b"), "{err_rev}");
    }
}
