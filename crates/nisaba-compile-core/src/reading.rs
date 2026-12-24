//! Semantic reading-order block extraction for the accessible Text View.
//!
//! Walks the laid-out [`PagedDocument`] frames and Typst 0.15 semantic
//! [`FrameItem::Tag`] markers to produce a flat, reading-order sequence of
//! [`ReadingBlock`] items with UTF-16 source ranges, equation source text for
//! screen readers, table rows with header flags, image/figure alt text, and
//! deterministic, stable block IDs.

use std::collections::{BTreeMap, HashMap};

use typst::foundations::{Content, Smart, StyleChain};
use typst::introspection::{Location, Tag};
use typst::layout::{Abs, Frame, FrameItem, HideElem, Point, RepeatElem, Transform};
use typst::math::EquationElem;
use typst::model::{
    Destination, FigureCaption, FigureElem, FootnoteEntry, HeadingElem, OutlineEntry, ParElem,
    QuoteElem, TableCell, TableElem, TitleElem,
};
use typst::pdf::{ArtifactElem, PdfMarkerTag, PdfMarkerTagKind, TableCellKind};
use typst::syntax::{FileId, Span, VirtualRoot};
use typst::text::{RawElem, RawLine, TextItem};
use typst::utils::hash128;
use typst::visualize::ImageElem;
use typst_layout::PagedDocument;

use crate::text_layer::next_char_end;
use crate::{Entry, ProjectWorld};

/// One contiguous run of text inside a [`ReadingBlock`], linked to source when available.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ReadingSegment {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start: Option<usize>, // UTF-16 offset
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end: Option<usize>, // UTF-16 offset
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>, // target block ID for internal refs if resolvable
}

/// One cell inside a `"table"` [`ReadingBlock`].
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ReadingCell {
    pub header: bool,
    pub blocks: Vec<ReadingBlock>,
}

/// One semantic block in reading order for the accessible Text View.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ReadingBlock {
    pub id: String,
    /// `"heading"` | `"paragraph"` | `"item"` | `"quote"` | `"equation"` | `"figure"`
    /// | `"table"` | `"caption"` | `"footnote"` | `"raw"` | `"reference-entry"` | `"other"`
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub level: Option<u8>,
    pub page: usize, // 0-indexed
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alt: Option<String>,
    pub segments: Vec<ReadingSegment>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rows: Option<Vec<Vec<ReadingCell>>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum BlockOrigin {
    /// Emitted explicitly by a semantic tag.
    Tagged,
    /// Synthesized for bare text outside any semantic tag.
    Fallback,
}

struct LastTextPos {
    end_x: f64,
    y: f64,
    size: f64,
    after_inline_eq: bool,
}

struct OpenBlock {
    kind: &'static str,
    level: Option<u8>,
    page: usize,
    alt: Option<String>,
    loc: Option<Location>,
    anchor: Option<(String, usize)>,
    segments: Vec<ReadingSegment>,
    seg_links: Vec<(usize, Destination)>,
    rows: Option<Vec<Vec<ReadingCell>>>,
    last_text: Option<LastTextPos>,
    y_min: f64,
    y_max: f64,
    raw_line_seen: bool,
    par_count: usize,
    saw_image: bool,
    saw_structured_child: bool,
    origin: BlockOrigin,
}

impl OpenBlock {
    fn new(kind: &'static str, page: usize, loc: Option<Location>, origin: BlockOrigin) -> Self {
        Self {
            kind,
            level: None,
            page,
            alt: None,
            loc,
            anchor: None,
            segments: Vec::new(),
            seg_links: Vec::new(),
            rows: None,
            last_text: None,
            y_min: f64::INFINITY,
            y_max: f64::NEG_INFINITY,
            raw_line_seen: false,
            par_count: 0,
            saw_image: false,
            saw_structured_child: false,
            origin,
        }
    }

    fn record_y(&mut self, y0: f64, y1: f64) {
        self.y_min = self.y_min.min(y0);
        self.y_max = self.y_max.max(y1);
    }

    fn set_anchor(&mut self, path: &str, start_utf16: usize) {
        if self.anchor.is_none() {
            self.anchor = Some((path.to_owned(), start_utf16));
        }
    }

    fn has_meaningful_content(&self) -> bool {
        self.segments.iter().any(|seg| !seg.text.trim().is_empty())
            || self.alt.as_deref().is_some_and(|a| !a.trim().is_empty())
            || self.rows.as_ref().is_some_and(|r| !r.is_empty())
    }

    fn is_empty_figure_wrapper(&self) -> bool {
        self.kind == "figure"
            && self.saw_structured_child
            && !self.saw_image
            && self.alt.as_deref().is_none_or(|a| a.trim().is_empty())
            && self.segments.iter().all(|s| s.text.trim().is_empty())
    }

    fn push_raw_text(
        &mut self,
        text: &str,
        path: Option<String>,
        start: Option<usize>,
        end: Option<usize>,
        link: Option<Destination>,
    ) {
        if text.is_empty() {
            return;
        }
        if let (Some(p), Some(s)) = (&path, start) {
            self.set_anchor(p, s);
        }
        let prev_link = self
            .seg_links
            .last()
            .filter(|(idx, _)| *idx + 1 == self.segments.len())
            .map(|(_, d)| d);
        let can_coalesce = prev_link == link.as_ref()
            && self.segments.last().is_some_and(|prev| {
                match ((&prev.path, prev.start, prev.end), (&path, start, end)) {
                    ((Some(pp), Some(ps), Some(pe)), (Some(np), Some(ns), Some(ne))) => {
                        let verbatim_adjacent = pp == np
                            && pe == ns
                            && pe.checked_sub(ps) == Some(prev.text.encode_utf16().count())
                            && ne.checked_sub(ns) == Some(text.encode_utf16().count());
                        // Generated cross-reference links (e.g. `@sec:a` -> "Section 1")
                        // emit each glyph against the same `@label` span and link target.
                        let same_link_span = link.is_some() && pp == np && ps == ns;
                        verbatim_adjacent || same_link_span
                    }
                    ((None, None, None), (None, None, None)) => true,
                    _ => false,
                }
            });
        if can_coalesce && let Some(prev) = self.segments.last_mut() {
            prev.text.push_str(text);
            if let (Some(pe), Some(ne)) = (prev.end, end) {
                prev.end = Some(pe.max(ne));
            }
            return;
        }
        let seg_idx = self.segments.len();
        self.segments.push(ReadingSegment {
            text: text.to_owned(),
            path,
            start,
            end,
            target: None,
        });
        if let Some(dest) = link {
            self.seg_links.push((seg_idx, dest));
        }
    }

    fn ends_with_soft_hyphen(&self) -> bool {
        self.segments
            .last()
            .is_some_and(|s| s.text.ends_with('\u{00AD}'))
    }

    fn strip_trailing_soft_hyphen(&mut self) {
        if let Some(last) = self.segments.last_mut()
            && last.text.ends_with('\u{00AD}')
        {
            last.text.pop();
            if last.text.is_empty() {
                self.segments.pop();
            } else if let (Some(start), Some(end)) = (last.start, last.end) {
                let len = last.text.encode_utf16().count();
                if end.saturating_sub(start) == len + 1 {
                    last.end = Some(start + len);
                }
            }
        }
    }

    fn last_char(&self) -> Option<char> {
        self.segments
            .iter()
            .rev()
            .find_map(|s| s.text.chars().next_back())
    }

    fn ends_with_whitespace(&self) -> bool {
        self.last_char().is_some_and(char::is_whitespace)
    }

    fn push_separator(&mut self, sep: &str) {
        let Some(last) = self.segments.last_mut() else {
            return;
        };
        if last.text.ends_with(sep) {
            return;
        }
        if last.path.is_none() {
            last.text.push_str(sep);
        } else {
            self.segments.push(ReadingSegment {
                text: sep.to_owned(),
                path: None,
                start: None,
                end: None,
                target: None,
            });
        }
    }
}

struct TableCellBuilder {
    x: usize,
    y: usize,
    header: bool,
    blocks: Vec<ReadingBlock>,
}

struct TableBuilder {
    page: usize,
    loc: Option<Location>,
    anchor: Option<(String, usize)>,
    default_row_headers: Vec<bool>,
    cells: Vec<TableCellBuilder>,
}

enum StackKind {
    Skip,
    Transparent,
    Block(OpenBlock),
    Figure(OpenBlock),
    Equation {
        suppressed: bool,
        block: Option<OpenBlock>,
    },
    Table(TableBuilder),
    TableCell(TableCellBuilder),
    ListItemBody(OpenBlock),
}

struct StackFrame {
    loc: Option<Location>,
    kind: StackKind,
}

struct LinkRect {
    x0: f64,
    y0: f64,
    x1: f64,
    y1: f64,
    dest: Destination,
}

struct PendingLink {
    block_idx: usize,
    seg_idx: usize,
    dest: Destination,
}

struct BlockAnchor {
    page: usize,
    y_min: f64,
    y_max: f64,
    id: String,
}

struct Extractor<'a> {
    world: &'a ProjectWorld,
    blocks: Vec<ReadingBlock>,
    stack: Vec<StackFrame>,
    current_page: usize,
    skip_depth: usize,
    suppress_text_depth: usize,
    id_counts: HashMap<String, usize>,
    fallback_count: usize,
    loc_to_block_id: HashMap<Location, String>,
    block_anchors: Vec<BlockAnchor>,
    pending_links: Vec<PendingLink>,
    page_links: Vec<LinkRect>,
    /// Tracks tags whose `loc` belongs to an active block, so internal cross-refs resolve accurately.
    active_locs: Vec<Location>,
    /// Cached `(byte_offset, utf16_offset)` checkpoints per file for fast UTF-16 conversion.
    utf16_index: HashMap<FileId, Vec<(usize, usize)>>,
}

impl<'a> Extractor<'a> {
    fn new(world: &'a ProjectWorld) -> Self {
        Self {
            world,
            blocks: Vec::new(),
            stack: Vec::new(),
            current_page: 0,
            skip_depth: 0,
            suppress_text_depth: 0,
            id_counts: HashMap::new(),
            fallback_count: 0,
            loc_to_block_id: HashMap::new(),
            block_anchors: Vec::new(),
            pending_links: Vec::new(),
            page_links: Vec::new(),
            active_locs: Vec::new(),
            utf16_index: HashMap::new(),
        }
    }

    fn alloc_id(&mut self, block: &OpenBlock) -> String {
        let short_kind = short_kind(block.kind);
        let base = if let Some((path, start)) = &block.anchor {
            let hash = hash128(path);
            let tag = hash & 0x00FF_FFFF;
            format!("b-{short_kind}-{tag:06x}-{start}")
        } else {
            let idx = self.fallback_count;
            self.fallback_count += 1;
            format!("b-{short_kind}-p{}-{idx}", block.page)
        };
        let count = self.id_counts.entry(base.clone()).or_insert(0);
        let id = if *count == 0 {
            base
        } else {
            format!("{base}-{count}")
        };
        *count += 1;
        id
    }

    fn alloc_table_id(&mut self, table: &TableBuilder) -> String {
        let base = if let Some((path, start)) = &table.anchor {
            let hash = hash128(path);
            let tag = hash & 0x00FF_FFFF;
            format!("b-tbl-{tag:06x}-{start}")
        } else {
            let idx = self.fallback_count;
            self.fallback_count += 1;
            format!("b-tbl-p{}-{idx}", table.page)
        };
        let count = self.id_counts.entry(base.clone()).or_insert(0);
        let id = if *count == 0 {
            base
        } else {
            format!("{base}-{count}")
        };
        *count += 1;
        id
    }

    fn inside_cell(&self) -> bool {
        self.stack
            .iter()
            .rev()
            .any(|f| matches!(f.kind, StackKind::TableCell(..)))
    }

    fn current_table_default_header(&self, y: usize) -> bool {
        for frame in self.stack.iter().rev() {
            if let StackKind::Table(tbl) = &frame.kind {
                return tbl.default_row_headers.get(y).copied().unwrap_or(false);
            }
        }
        false
    }

    fn record_table_anchor(&mut self, path: &str, start: usize) {
        for frame in self.stack.iter_mut().rev() {
            if let StackKind::Table(tbl) = &mut frame.kind {
                if tbl.anchor.is_none() {
                    tbl.anchor = Some((path.to_owned(), start));
                }
                break;
            }
        }
    }

    fn active_block_mut(&mut self) -> Option<&mut OpenBlock> {
        active_block_in_stack(&mut self.stack)
    }

    fn ensure_block_mut(&mut self) -> Option<&mut OpenBlock> {
        if self.skip_depth > 0 || self.suppress_text_depth > 0 {
            return None;
        }
        if self.active_block_mut().is_none() {
            // Check whether we're inside a table cell without an inner paragraph.
            let cell_idx = self
                .stack
                .iter()
                .rposition(|f| matches!(f.kind, StackKind::TableCell(..)));
            if cell_idx.is_some()
                || !self
                    .stack
                    .iter()
                    .any(|f| matches!(f.kind, StackKind::Table(..)))
            {
                let block =
                    OpenBlock::new("paragraph", self.current_page, None, BlockOrigin::Fallback);
                self.stack.push(StackFrame {
                    loc: None,
                    kind: StackKind::Block(block),
                });
            }
        }
        self.active_block_mut()
    }

    fn flush_fallback_blocks(&mut self) {
        while self.stack.last().is_some_and(
            |f| matches!(&f.kind, StackKind::Block(b) if b.origin == BlockOrigin::Fallback),
        ) {
            if let Some(frame) = self.stack.pop()
                && let StackKind::Block(b) = frame.kind
            {
                self.emit_block(b);
            }
        }
    }

    fn emit_block(&mut self, block: OpenBlock) {
        if block.is_empty_figure_wrapper() || !block.has_meaningful_content() {
            return;
        }
        let id = self.alloc_id(&block);
        if let Some(loc) = block.loc {
            self.loc_to_block_id.insert(loc, id.clone());
        }
        for loc in self.active_locs.drain(..) {
            self.loc_to_block_id
                .entry(loc)
                .or_insert_with(|| id.clone());
        }
        if block.y_min.is_finite() && block.y_max.is_finite() {
            self.block_anchors.push(BlockAnchor {
                page: block.page,
                y_min: block.y_min,
                y_max: block.y_max,
                id: id.clone(),
            });
        }
        let seg_links = block.seg_links;
        let out = ReadingBlock {
            id,
            kind: block.kind.to_owned(),
            level: block.level,
            page: block.page,
            alt: block.alt,
            segments: block.segments,
            rows: block.rows,
        };

        // If inside a table cell, append to that cell's blocks instead of top-level.
        if let Some(cell_frame) = self.stack.iter_mut().rev().find_map(|f| match &mut f.kind {
            StackKind::TableCell(cell) => Some(cell),
            _ => None,
        }) {
            cell_frame.blocks.push(out);
            return;
        }

        let top_idx = self.blocks.len();
        for (seg_idx, dest) in seg_links {
            self.pending_links.push(PendingLink {
                block_idx: top_idx,
                seg_idx,
                dest,
            });
        }
        self.blocks.push(out);
    }

    fn mark_enclosing_figure_structured(&mut self) {
        for frame in self.stack.iter_mut().rev() {
            if let StackKind::Figure(fig) = &mut frame.kind {
                fig.saw_structured_child = true;
                break;
            }
        }
    }

    fn visit_page(&mut self, page_idx: usize, frame: &Frame) {
        self.current_page = page_idx;
        self.page_links.clear();
        collect_link_rects(frame, Transform::identity(), &mut self.page_links);
        self.visit_frame(frame, Transform::identity());
        self.flush_fallback_blocks();
    }

    fn visit_frame(&mut self, frame: &Frame, ts: Transform) {
        for (pos, item) in frame.items() {
            let item_ts = ts.pre_concat(Transform::translate(pos.x, pos.y));
            match item {
                FrameItem::Group(group) => {
                    self.visit_frame(&group.frame, item_ts.pre_concat(group.transform));
                }
                FrameItem::Tag(Tag::Start(elem, _flags)) => {
                    self.handle_tag_start(elem);
                }
                FrameItem::Tag(Tag::End(loc, _key, _flags)) => {
                    self.handle_tag_end(*loc);
                }
                FrameItem::Text(text) => {
                    self.handle_text(text, item_ts);
                }
                FrameItem::Image(image, _size, span) => {
                    self.handle_image(image.alt(), *span);
                }
                FrameItem::Shape(..) | FrameItem::Link(..) => {}
            }
        }
    }

    fn push_simple_block(
        &mut self,
        kind: &'static str,
        level: Option<u8>,
        loc: Option<Location>,
        span: Span,
    ) {
        self.flush_fallback_blocks();
        let mut block = OpenBlock::new(kind, self.current_page, loc, BlockOrigin::Tagged);
        block.level = level;
        if let Some((path, start, _)) = span_range_utf16(self.world, &mut self.utf16_index, span) {
            block.set_anchor(&path, start);
        }
        self.stack.push(StackFrame {
            loc,
            kind: StackKind::Block(block),
        });
    }

    fn handle_table_start(
        &mut self,
        table: &typst::foundations::Packed<TableElem>,
        loc: Option<Location>,
    ) {
        self.flush_fallback_blocks();
        self.mark_enclosing_figure_structured();
        let mut default_row_headers = Vec::new();
        if let Some(grid) = table.grid.as_deref() {
            let row_count = grid.non_gutter_row_count();
            let mut grid_headers = grid.headers.iter().peekable();
            default_row_headers.reserve(row_count);
            for y in 0..row_count {
                let grid_y = if grid.has_gutter { 2 * y } else { y };
                while grid_headers.next_if(|h| h.range.end <= grid_y).is_some() {}
                let is_hdr = grid_headers
                    .peek()
                    .is_some_and(|h| h.range.contains(&grid_y));
                default_row_headers.push(is_hdr);
            }
        }
        let anchor = span_range_utf16(self.world, &mut self.utf16_index, table.span())
            .map(|(p, s, _)| (p, s));
        self.stack.push(StackFrame {
            loc,
            kind: StackKind::Table(TableBuilder {
                page: self.current_page,
                loc: loc.or_else(|| table.location()),
                anchor,
                default_row_headers,
                cells: Vec::new(),
            }),
        });
    }

    fn handle_table_cell_start(
        &mut self,
        cell: &typst::foundations::Packed<TableCell>,
        loc: Option<Location>,
        styles: StyleChain,
    ) {
        if cell.is_repeated.get(styles) {
            self.skip_depth += 1;
            self.stack.push(StackFrame {
                loc,
                kind: StackKind::Skip,
            });
            return;
        }
        let x = match cell.x.get(styles) {
            Smart::Custom(v) => v,
            Smart::Auto => 0,
        };
        let y = match cell.y.get(styles) {
            Smart::Custom(v) => v,
            Smart::Auto => 0,
        };
        let header = match cell.kind.get(styles) {
            Smart::Custom(TableCellKind::Header(..)) => true,
            Smart::Custom(TableCellKind::Data | TableCellKind::Footer) => false,
            Smart::Auto => self.current_table_default_header(y),
        };
        if let Some((path, start, _)) =
            span_range_utf16(self.world, &mut self.utf16_index, cell.span())
        {
            self.record_table_anchor(&path, start);
        }
        self.stack.push(StackFrame {
            loc,
            kind: StackKind::TableCell(TableCellBuilder {
                x,
                y,
                header,
                blocks: Vec::new(),
            }),
        });
    }

    fn handle_figure_start(
        &mut self,
        figure: &typst::foundations::Packed<FigureElem>,
        loc: Option<Location>,
        styles: StyleChain,
    ) {
        self.flush_fallback_blocks();
        let mut block = OpenBlock::new("figure", self.current_page, loc, BlockOrigin::Tagged);
        block.alt = figure
            .alt
            .get_ref(styles)
            .as_ref()
            .map(|s| s.as_str().to_owned());
        if let Some((path, start, _)) =
            span_range_utf16(self.world, &mut self.utf16_index, figure.span())
        {
            block.set_anchor(&path, start);
        }
        self.stack.push(StackFrame {
            loc,
            kind: StackKind::Figure(block),
        });
    }

    fn handle_raw_line(&mut self, loc: Option<Location>) {
        if let Some(block) = self.active_block_mut()
            && block.kind == "raw"
        {
            if block.raw_line_seen {
                block.push_raw_text("\n", None, None, None, None);
            }
            block.raw_line_seen = true;
        }
        self.stack.push(StackFrame {
            loc,
            kind: StackKind::Transparent,
        });
    }

    fn handle_tag_start(&mut self, elem: &Content) {
        let loc = elem.location();
        let styles = StyleChain::default();
        let push_transparent = |this: &mut Self| {
            this.stack.push(StackFrame {
                loc,
                kind: StackKind::Transparent,
            });
        };

        // Always skip hidden elements, repeated layout headers/footers, and artifacts.
        if elem.to_packed::<HideElem>().is_some()
            || elem.to_packed::<RepeatElem>().is_some()
            || elem.to_packed::<ArtifactElem>().is_some()
        {
            self.skip_depth += 1;
            self.stack.push(StackFrame {
                loc,
                kind: StackKind::Skip,
            });
            return;
        }
        if self.skip_depth > 0 {
            push_transparent(self);
            return;
        }
        if let Some(marker) = elem.to_packed::<PdfMarkerTag>() {
            self.handle_pdf_marker(marker, loc);
        } else if let Some(heading) = elem.to_packed::<HeadingElem>() {
            let level = u8::try_from(heading.depth.get(styles).get().clamp(1, 6)).unwrap_or(6);
            self.push_simple_block("heading", Some(level), loc, heading.span());
        } else if elem.to_packed::<TitleElem>().is_some() {
            self.push_simple_block("heading", Some(1), loc, elem.span());
        } else if let Some(equation) = elem.to_packed::<EquationElem>() {
            self.handle_equation_start(equation, loc, styles);
        } else if let Some(figure) = elem.to_packed::<FigureElem>() {
            self.handle_figure_start(figure, loc, styles);
        } else if elem.to_packed::<FigureCaption>().is_some() {
            self.mark_enclosing_figure_structured();
            self.push_simple_block("caption", None, loc, elem.span());
        } else if let Some(image) = elem.to_packed::<ImageElem>() {
            if let Some(alt) = image.alt.get_ref(styles).as_ref() {
                self.handle_image(Some(alt.as_str()), image.span());
            }
            push_transparent(self);
        } else if let Some(table) = elem.to_packed::<TableElem>() {
            self.handle_table_start(table, loc);
        } else if let Some(cell) = elem.to_packed::<TableCell>() {
            self.handle_table_cell_start(cell, loc, styles);
        } else if let Some(quote) = elem.to_packed::<QuoteElem>()
            && quote.block.get(styles)
        {
            self.push_simple_block("quote", None, loc, quote.span());
        } else if let Some(raw) = elem.to_packed::<RawElem>()
            && raw.block.get(styles)
        {
            self.mark_enclosing_figure_structured();
            self.push_simple_block("raw", None, loc, raw.span());
        } else if elem.to_packed::<RawLine>().is_some() {
            self.handle_raw_line(loc);
        } else if elem.to_packed::<FootnoteEntry>().is_some() {
            self.push_simple_block("footnote", None, loc, elem.span());
        } else if elem.to_packed::<OutlineEntry>().is_some() {
            self.push_simple_block("item", None, loc, elem.span());
        } else if elem.to_packed::<ParElem>().is_some() {
            self.handle_par_start(elem, loc);
        } else {
            if let Some(l) = loc {
                self.active_locs.push(l);
            }
            push_transparent(self);
        }
    }

    fn handle_pdf_marker(
        &mut self,
        marker: &typst::foundations::Packed<PdfMarkerTag>,
        loc: Option<Location>,
    ) {
        match marker.kind {
            PdfMarkerTagKind::ListItemLabel => {
                // Skip decorative bullet/number markers so list items read cleanly.
                self.skip_depth += 1;
                self.stack.push(StackFrame {
                    loc,
                    kind: StackKind::Skip,
                });
            }
            PdfMarkerTagKind::ListItemBody | PdfMarkerTagKind::TermsItemBody => {
                self.flush_fallback_blocks();
                let mut block = OpenBlock::new("item", self.current_page, loc, BlockOrigin::Tagged);
                if let Some((path, start, _)) =
                    span_range_utf16(self.world, &mut self.utf16_index, marker.span())
                {
                    block.set_anchor(&path, start);
                }
                self.stack.push(StackFrame {
                    loc,
                    kind: StackKind::ListItemBody(block),
                });
            }
            PdfMarkerTagKind::TermsItemLabel => {
                self.push_simple_block("item", None, loc, marker.span());
            }
            PdfMarkerTagKind::BibEntry => {
                self.push_simple_block("reference-entry", None, loc, marker.span());
            }
            PdfMarkerTagKind::Bibliography(_)
            | PdfMarkerTagKind::OutlineBody
            | PdfMarkerTagKind::Label => {
                self.stack.push(StackFrame {
                    loc,
                    kind: StackKind::Transparent,
                });
            }
        }
    }

    fn handle_par_start(&mut self, elem: &Content, loc: Option<Location>) {
        // Inside a semantic text container (heading, caption, quote, item, footnote, reference-entry),
        // fold paragraphs into that container instead of fragmenting it into sibling blocks.
        if let Some(container) = self.active_block_mut()
            && matches!(
                container.kind,
                "heading" | "caption" | "quote" | "item" | "footnote" | "reference-entry"
            )
        {
            if container.par_count > 0
                && !container.segments.is_empty()
                && !container.ends_with_whitespace()
            {
                container.push_separator(" ");
            }
            container.par_count += 1;
            self.stack.push(StackFrame {
                loc,
                kind: StackKind::Transparent,
            });
            return;
        }

        // Inside a table cell or at top level, open a dedicated paragraph block.
        self.flush_fallback_blocks();
        let mut block = OpenBlock::new("paragraph", self.current_page, loc, BlockOrigin::Tagged);
        if let Some((path, start, _)) =
            span_range_utf16(self.world, &mut self.utf16_index, elem.span())
        {
            block.set_anchor(&path, start);
        }
        let _ = self.inside_cell();
        self.stack.push(StackFrame {
            loc,
            kind: StackKind::Block(block),
        });
    }

    fn handle_equation_start(
        &mut self,
        equation: &typst::foundations::Packed<EquationElem>,
        loc: Option<Location>,
        styles: StyleChain,
    ) {
        let is_block = equation.block.get(styles);
        let span_info = span_range_utf16(self.world, &mut self.utf16_index, equation.span());
        let raw_source = extract_equation_source(self.world, equation.span());
        let explicit_alt = equation
            .alt
            .get_ref(styles)
            .as_ref()
            .map(|s| s.as_str().trim().to_owned())
            .filter(|s| !s.is_empty());
        if is_block {
            let readable = explicit_alt.or(raw_source);
            self.flush_fallback_blocks();
            self.mark_enclosing_figure_structured();
            let mut block = OpenBlock::new("equation", self.current_page, loc, BlockOrigin::Tagged);
            block.alt.clone_from(&readable);
            let suppressed = readable.is_some();
            if let Some((path, start, end)) = span_info {
                block.set_anchor(&path, start);
                if let Some(text) = readable {
                    block.push_raw_text(&text, Some(path), Some(start), Some(end), None);
                }
            } else if let Some(text) = readable {
                block.push_raw_text(&text, None, None, None, None);
            }
            if suppressed {
                self.suppress_text_depth += 1;
            }
            self.stack.push(StackFrame {
                loc,
                kind: StackKind::Equation {
                    suppressed,
                    block: Some(block),
                },
            });
        } else {
            let readable =
                explicit_alt.or_else(|| raw_source.filter(|src| !is_inline_symbol_equation(src)));
            let suppressed = readable.is_some();
            if let Some(text) = readable
                && let Some(block) = self.ensure_block_mut()
            {
                if block
                    .last_char()
                    .is_some_and(|ch| !is_no_space_before_inline_math(ch))
                {
                    block.push_separator(" ");
                }
                if let Some((path, start, end)) = span_info {
                    block.push_raw_text(&text, Some(path), Some(start), Some(end), None);
                } else {
                    block.push_raw_text(&text, None, None, None, None);
                }
                if let Some(last) = &mut block.last_text {
                    last.after_inline_eq = true;
                }
            }
            if suppressed {
                self.suppress_text_depth += 1;
            }
            self.stack.push(StackFrame {
                loc,
                kind: StackKind::Equation {
                    suppressed,
                    block: None,
                },
            });
        }
    }

    fn handle_tag_end(&mut self, loc: Location) {
        let Some(pos) = self.stack.iter().rposition(|f| f.loc == Some(loc)) else {
            return;
        };

        // Close any fallback blocks that sat inside this element before popping.
        while self.stack.len() > pos + 1 {
            if let Some(top) = self.stack.pop() {
                self.finish_frame(top);
            }
        }
        if let Some(frame) = self.stack.pop() {
            self.finish_frame(frame);
        }
    }

    fn finish_frame(&mut self, frame: StackFrame) {
        match frame.kind {
            StackKind::Skip => {
                self.skip_depth = self.skip_depth.saturating_sub(1);
            }
            StackKind::Transparent => {}
            StackKind::Block(b) | StackKind::Figure(b) | StackKind::ListItemBody(b) => {
                self.emit_block(b);
            }
            StackKind::Equation {
                suppressed, block, ..
            } => {
                if suppressed {
                    self.suppress_text_depth = self.suppress_text_depth.saturating_sub(1);
                }
                if let Some(b) = block {
                    self.emit_block(b);
                }
            }
            StackKind::TableCell(cell) => {
                if let Some(tbl) = self.stack.iter_mut().rev().find_map(|f| match &mut f.kind {
                    StackKind::Table(t) => Some(t),
                    _ => None,
                }) {
                    tbl.cells.push(cell);
                }
            }
            StackKind::Table(tbl) => {
                self.emit_table(tbl);
            }
        }
    }

    fn emit_table(&mut self, tbl: TableBuilder) {
        if tbl.cells.is_empty() {
            return;
        }
        let id = self.alloc_table_id(&tbl);
        let tbl_loc = tbl.loc;
        let tbl_page = tbl.page;
        let mut by_row: BTreeMap<usize, Vec<TableCellBuilder>> = BTreeMap::new();
        for cell in tbl.cells {
            by_row.entry(cell.y).or_default().push(cell);
        }
        let mut rows = Vec::with_capacity(by_row.len());
        for (_y, mut row_cells) in by_row {
            row_cells.sort_by_key(|c| c.x);
            let out_row: Vec<ReadingCell> = row_cells
                .into_iter()
                .map(|c| ReadingCell {
                    header: c.header,
                    blocks: c.blocks,
                })
                .collect();
            rows.push(out_row);
        }

        if let Some(loc) = tbl_loc {
            self.loc_to_block_id.insert(loc, id.clone());
        }
        let out = ReadingBlock {
            id,
            kind: "table".to_owned(),
            level: None,
            page: tbl_page,
            alt: None,
            segments: Vec::new(),
            rows: Some(rows),
        };

        if let Some(cell_frame) = self.stack.iter_mut().rev().find_map(|f| match &mut f.kind {
            StackKind::TableCell(cell) => Some(cell),
            _ => None,
        }) {
            cell_frame.blocks.push(out);
            return;
        }
        self.blocks.push(out);
    }

    fn handle_image(&mut self, alt: Option<&str>, span: Span) {
        if self.skip_depth > 0 {
            return;
        }
        let cleaned_alt = alt
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        // Attach to enclosing figure if present.
        if let Some(fig) = self.stack.iter_mut().rev().find_map(|f| match &mut f.kind {
            StackKind::Figure(b) => Some(b),
            _ => None,
        }) {
            fig.saw_image = true;
            if fig.alt.is_none() {
                fig.alt = cleaned_alt;
            }
            if let Some((path, start, _)) =
                span_range_utf16(self.world, &mut self.utf16_index, span)
            {
                fig.set_anchor(&path, start);
            }
            return;
        }

        // Standalone image outside a figure: emit a figure block when alt text is present.
        if let Some(alt_text) = cleaned_alt {
            self.flush_fallback_blocks();
            let mut block = OpenBlock::new("figure", self.current_page, None, BlockOrigin::Tagged);
            block.saw_image = true;
            block.alt = Some(alt_text);
            if let Some((path, start, _)) =
                span_range_utf16(self.world, &mut self.utf16_index, span)
            {
                block.set_anchor(&path, start);
            }
            self.emit_block(block);
        }
    }

    fn handle_text(&mut self, text: &TextItem, item_ts: Transform) {
        if self.skip_depth > 0 || self.suppress_text_depth > 0 || text.glyphs.is_empty() {
            return;
        }
        let metrics = text.font.metrics();
        let ascender = metrics.ascender.at(text.size);
        let descender = metrics.descender.at(text.size);
        let height = (ascender - descender).max(text.size);
        let top_left = Point::new(Abs::zero(), -ascender).transform(item_ts);
        let bottom_right = Point::new(text.width(), -ascender + height).transform(item_ts);
        let run_x = top_left.x.to_pt();
        let run_end_x = bottom_right.x.to_pt();
        let run_y = top_left.y.to_pt();
        let run_bottom = bottom_right.y.to_pt();
        let font_size = text.size.to_pt().max(1.0);
        let mid_x = f64::midpoint(run_x, run_end_x);
        let mid_y = f64::midpoint(run_y, run_bottom);

        let link_dest = self
            .page_links
            .iter()
            .find(|lr| mid_x >= lr.x0 && mid_x <= lr.x1 && mid_y >= lr.y0 && mid_y <= lr.y1)
            .map(|lr| lr.dest.clone());

        if self.ensure_block_mut().is_none() {
            return;
        }
        let world = self.world;
        let utf16_index = &mut self.utf16_index;
        let Some(block) = active_block_in_stack(&mut self.stack) else {
            return;
        };

        block.record_y(run_y, run_bottom);

        // Join visual lines cleanly, stripping soft hyphens at line breaks.
        let first_char = text.text.chars().next();
        if block.ends_with_soft_hyphen() {
            block.strip_trailing_soft_hyphen();
        } else if block.kind != "raw"
            && let Some(prev) = &block.last_text
            && !block.ends_with_whitespace()
            && !first_char.is_some_and(char::is_whitespace)
        {
            let new_line = (run_y - prev.y).abs() > prev.size.max(font_size) * 0.45;
            let gap = run_x - prev.end_x;
            let word_gap = gap > font_size * 0.15;
            let after_opener = block.last_char().is_some_and(is_no_space_after_char);
            let before_closer = first_char.is_some_and(is_closing_punct)
                || (prev.after_inline_eq && first_char.is_some_and(is_dash_char));
            if !after_opener && !before_closer && (new_line || word_gap) {
                block.push_separator(" ");
            }
        }

        // Walk glyphs and emit source-linked text segments.
        let mut cursor_byte = 0usize;
        for (idx, glyph) in text.glyphs.iter().enumerate() {
            let range = glyph.range();
            let slice_start = range.start.max(cursor_byte).min(text.text.len());
            let slice_end = range.end.max(slice_start).min(text.text.len());
            if slice_end <= slice_start
                || !text.text.is_char_boundary(slice_start)
                || !text.text.is_char_boundary(slice_end)
            {
                continue;
            }
            let chunk = &text.text[slice_start..slice_end];
            cursor_byte = slice_end;

            let span = glyph.span.0;
            let resolved = resolve_glyph_utf16_range(
                world,
                utf16_index,
                text,
                idx,
                span,
                usize::from(glyph.span.1),
            );
            match resolved {
                Some((path, s, e)) => {
                    block.push_raw_text(chunk, Some(path), Some(s), Some(e), link_dest.clone());
                }
                None => {
                    block.push_raw_text(chunk, None, None, None, link_dest.clone());
                }
            }
        }

        block.last_text = Some(LastTextPos {
            end_x: run_end_x,
            y: run_y,
            size: font_size,
            after_inline_eq: false,
        });
    }

    fn resolve_links(&mut self) {
        let pending = std::mem::take(&mut self.pending_links);
        for item in pending {
            let target_id = match item.dest {
                Destination::Location(loc) => self.loc_to_block_id.get(&loc).cloned(),
                Destination::Position(pos) => {
                    let page_idx = pos.page.get().saturating_sub(1);
                    let py = pos.point.y.to_pt();
                    self.block_anchors
                        .iter()
                        .filter(|a| a.page == page_idx)
                        .min_by(|a, b| {
                            let da = dist_to_interval(py, a.y_min, a.y_max);
                            let db = dist_to_interval(py, b.y_min, b.y_max);
                            da.total_cmp(&db)
                        })
                        .map(|a| a.id.clone())
                }
                Destination::Url(_) => None,
            };
            let Some(target_id) = target_id else {
                continue;
            };
            let seg = self
                .blocks
                .get_mut(item.block_idx)
                .and_then(|b| b.segments.get_mut(item.seg_idx));
            if let Some(seg) = seg {
                seg.target = Some(target_id);
            }
        }
    }
}

fn active_block_in_stack(stack: &mut [StackFrame]) -> Option<&mut OpenBlock> {
    for frame in stack.iter_mut().rev() {
        match &mut frame.kind {
            StackKind::Block(b) | StackKind::Figure(b) | StackKind::ListItemBody(b) => {
                return Some(b);
            }
            StackKind::Equation { block: Some(b), .. } => return Some(b),
            StackKind::TableCell(..) | StackKind::Table(..) => return None,
            StackKind::Skip | StackKind::Transparent | StackKind::Equation { .. } => {}
        }
    }
    None
}

fn dist_to_interval(v: f64, min: f64, max: f64) -> f64 {
    if v < min {
        min - v
    } else if v > max {
        v - max
    } else {
        0.0
    }
}

fn short_kind(kind: &'static str) -> &'static str {
    match kind {
        "heading" => "h",
        "paragraph" => "p",
        "item" => "li",
        "quote" => "q",
        "equation" => "eq",
        "figure" => "fig",
        "table" => "tbl",
        "caption" => "cap",
        "footnote" => "fn",
        "raw" => "raw",
        "reference-entry" => "ref",
        _ => "blk",
    }
}

fn build_utf16_line_table(text: &str) -> Vec<(usize, usize)> {
    const CHUNK_BYTES: usize = 256;
    let mut table = Vec::with_capacity((text.len() / CHUNK_BYTES).saturating_add(16));
    table.push((0, 0));
    let mut u16_pos = 0usize;
    let mut last_byte = 0usize;
    for (byte_idx, ch) in text.char_indices() {
        let next_byte = byte_idx + ch.len_utf8();
        u16_pos += ch.len_utf16();
        if ch == '\n' || next_byte - last_byte >= CHUNK_BYTES {
            table.push((next_byte, u16_pos));
            last_byte = next_byte;
        }
    }
    table
}

fn byte_to_utf16_cached(
    cache: &mut HashMap<FileId, Vec<(usize, usize)>>,
    id: FileId,
    text: &str,
    byte: usize,
) -> usize {
    let table = cache
        .entry(id)
        .or_insert_with(|| build_utf16_line_table(text));
    let mut b = byte.min(text.len());
    while b > 0 && !text.is_char_boundary(b) {
        b -= 1;
    }
    let idx = match table.binary_search_by_key(&b, |&(line_byte, _)| line_byte) {
        Ok(i) => return table[i].1,
        Err(i) => i.saturating_sub(1),
    };
    let (line_byte, line_u16) = table[idx];
    line_u16 + text[line_byte..b].encode_utf16().count()
}

fn span_range_utf16(
    world: &ProjectWorld,
    cache: &mut HashMap<FileId, Vec<(usize, usize)>>,
    span: Span,
) -> Option<(String, usize, usize)> {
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
    let path = rooted.vpath().get_without_slash().to_owned();
    let text = source.text();
    Some((
        path,
        byte_to_utf16_cached(cache, id, text, range.start),
        byte_to_utf16_cached(cache, id, text, range.end),
    ))
}

fn resolve_glyph_utf16_range(
    world: &ProjectWorld,
    cache: &mut HashMap<FileId, Vec<(usize, usize)>>,
    text: &TextItem,
    idx: usize,
    span: Span,
    span_offset: usize,
) -> Option<(String, usize, usize)> {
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
    let path = rooted.vpath().get_without_slash().to_owned();
    let byte_start = (range.start + span_offset).min(range.end);
    let next_same_span_offset = text
        .glyphs
        .get(idx + 1)
        .filter(|n| n.span.0 == span)
        .map(|n| (range.start + usize::from(n.span.1)).min(range.end));
    let src_text = source.text();
    let byte_end = match next_same_span_offset {
        Some(nb) if nb > byte_start => nb,
        Some(_) => range.end,
        None => next_char_end(src_text, byte_start, range.end),
    };
    let start_utf16 = byte_to_utf16_cached(cache, id, src_text, byte_start);
    let end_utf16 = byte_to_utf16_cached(cache, id, src_text, byte_end.max(byte_start));
    Some((path, start_utf16, end_utf16))
}

fn is_inline_symbol_equation(src: &str) -> bool {
    let name = src.trim();
    let name = name.strip_prefix("sym.").unwrap_or(name);
    matches!(
        name,
        "dot"
            | "dot.c"
            | "dot.op"
            | "dot.basic"
            | "middot"
            | "bullet"
            | "dash.en"
            | "dash.em"
            | "times"
            | "ast"
            | "minus"
            | "plus.minus"
            | "approx"
            | "equiv"
            | "tilde"
            | "arrow.r"
            | "arrow.l"
            | "arrow.l.r"
    )
}

fn is_no_space_before_inline_math(ch: char) -> bool {
    ch.is_whitespace()
        || matches!(
            ch,
            '(' | '[' | '{' | '-' | '–' | '—' | '/' | '“' | '‘' | '"' | '\''
        )
}

fn is_no_space_after_char(ch: char) -> bool {
    matches!(ch, '(' | '[' | '{' | '-' | '–' | '—' | '“' | '‘')
}

fn is_closing_punct(ch: char) -> bool {
    matches!(ch, ')' | ']' | '}' | ',' | '.' | ';' | ':' | '!' | '?')
}

fn is_dash_char(ch: char) -> bool {
    matches!(ch, '-' | '–' | '—')
}

fn is_rel_op_char(ch: char) -> bool {
    matches!(ch, '<' | '>' | '=' | '!')
}

fn is_arrow_op_char(ch: char) -> bool {
    matches!(ch, '<' | '>' | '=' | '-')
}

/// Parses `op("...")` at `start` (allowing optional whitespace around the string)
/// and returns the unescaped content plus the byte index immediately after `)`.
fn parse_op_string_call(input: &str, start: usize) -> Option<(String, usize)> {
    if !input[start..].starts_with("op(") {
        return None;
    }
    if let Some(prev) = input[..start].chars().next_back()
        && (prev.is_ascii_alphanumeric() || prev == '_')
    {
        return None;
    }
    let mut i = start + "op(".len();
    let bytes = input.as_bytes();
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    if i >= bytes.len() || bytes[i] != b'"' {
        return None;
    }
    i += 1;
    let mut content = String::new();
    let mut chars = input[i..].char_indices();
    let mut closed = false;
    while let Some((rel, ch)) = chars.next() {
        if ch == '\\' {
            if let Some((_, escaped)) = chars.next() {
                match escaped {
                    '"' | '\\' => content.push(escaped),
                    other => {
                        content.push('\\');
                        content.push(other);
                    }
                }
            } else {
                content.push('\\');
            }
        } else if ch == '"' {
            i += rel + ch.len_utf8();
            closed = true;
            break;
        } else {
            content.push(ch);
        }
    }
    if !closed {
        return None;
    }
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    if i < bytes.len() && bytes[i] == b')' {
        Some((content, i + 1))
    } else {
        None
    }
}

fn humanize_math_source(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut i = 0usize;
    let mut pending_space = false;

    let push_token = |out: &mut String, pending_space: &mut bool, s: &str| {
        if *pending_space && !out.is_empty() {
            out.push(' ');
        }
        *pending_space = false;
        out.push_str(s);
    };
    let push_char = |out: &mut String, pending_space: &mut bool, ch: char| {
        if *pending_space && !out.is_empty() {
            out.push(' ');
        }
        *pending_space = false;
        out.push(ch);
    };

    while i < raw.len() {
        let rest = &raw[i..];
        let Some(ch) = rest.chars().next() else {
            break;
        };

        if ch.is_whitespace() {
            pending_space = true;
            i += ch.len_utf8();
            continue;
        }

        if ch == 'o'
            && let Some((label, end)) = parse_op_string_call(raw, i)
        {
            push_token(&mut out, &mut pending_space, &label);
            i = end;
            continue;
        }

        if ch == '\\'
            && let Some(next) = rest[ch.len_utf8()..].chars().next()
            && matches!(next, '%' | '$' | '_')
        {
            push_char(&mut out, &mut pending_space, next);
            i += ch.len_utf8() + next.len_utf8();
            continue;
        }

        let prev = raw[..i].chars().next_back();
        if let Some((op, symbol, is_arrow)) = [
            ("<=", "≤", false),
            (">=", "≥", false),
            ("!=", "≠", false),
            ("->", "→", true),
            ("<-", "←", true),
        ]
        .into_iter()
        .find(|(op, _, _)| rest.starts_with(op))
        {
            let next = raw[i + op.len()..].chars().next();
            let boundary_blocked = if is_arrow {
                prev.is_some_and(is_arrow_op_char) || next.is_some_and(is_arrow_op_char)
            } else {
                prev.is_some_and(is_rel_op_char) || next.is_some_and(is_rel_op_char)
            };
            if !boundary_blocked {
                push_token(&mut out, &mut pending_space, symbol);
                i += op.len();
                continue;
            }
        }

        push_char(&mut out, &mut pending_space, ch);
        i += ch.len_utf8();
    }

    out
}

fn extract_equation_source(world: &ProjectWorld, span: Span) -> Option<String> {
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
    let raw = source.text().get(range)?.trim();
    if raw.is_empty() {
        return None;
    }
    let inner = raw
        .strip_prefix('$')
        .and_then(|s| s.strip_suffix('$'))
        .map_or(raw, str::trim);
    if inner.is_empty() {
        return None;
    }
    let humanized = humanize_math_source(inner);
    if humanized.is_empty() {
        return None;
    }
    Some(humanized)
}

fn collect_link_rects(frame: &Frame, ts: Transform, out: &mut Vec<LinkRect>) {
    for (pos, item) in frame.items() {
        let item_ts = ts.pre_concat(Transform::translate(pos.x, pos.y));
        match item {
            FrameItem::Group(group) => {
                collect_link_rects(&group.frame, item_ts.pre_concat(group.transform), out);
            }
            FrameItem::Link(dest, size) => {
                if matches!(dest, Destination::Location(_) | Destination::Position(_)) {
                    let p0 = Point::zero().transform(item_ts);
                    let p1 = Point::new(size.x, size.y).transform(item_ts);
                    out.push(LinkRect {
                        x0: p0.x.to_pt().min(p1.x.to_pt()),
                        y0: p0.y.to_pt().min(p1.y.to_pt()),
                        x1: p0.x.to_pt().max(p1.x.to_pt()),
                        y1: p0.y.to_pt().max(p1.y.to_pt()),
                        dest: dest.clone(),
                    });
                }
            }
            FrameItem::Text(..)
            | FrameItem::Shape(..)
            | FrameItem::Image(..)
            | FrameItem::Tag(..) => {}
        }
    }
}

/// Extracts semantic reading-order blocks from the compiled document.
pub(crate) fn reading_blocks(
    world: &ProjectWorld,
    document: Option<&PagedDocument>,
) -> Vec<ReadingBlock> {
    let Some(document) = document else {
        return Vec::new();
    };
    let mut extractor = Extractor::new(world);
    for (page_idx, page) in document.pages().iter().enumerate() {
        extractor.visit_page(page_idx, &page.frame);
    }
    while let Some(frame) = extractor.stack.pop() {
        extractor.finish_frame(frame);
    }
    extractor.resolve_links();
    // Floating figures/tables placed at the top of page N+1 can close before a
    // paragraph that started on page N finishes; stably sort by page so page
    // markers stay monotonically non-decreasing while preserving intra-page order.
    extractor.blocks.sort_by_key(|b| b.page);
    extractor.blocks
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

    fn text_of(block: &super::ReadingBlock) -> String {
        block.segments.iter().map(|s| s.text.as_str()).collect()
    }

    #[test]
    fn extracts_headings_levels_1_to_3_and_paragraphs_with_source_ranges() {
        let mut c = compiler();
        let src = "\
= Title One

First paragraph text.

== Section Two

Second paragraph with *emphasis*.

=== Subsection Three

Third paragraph text.
";
        c.write("main.typ", FileContents::Text(src.into()));
        let res = c.compile();
        assert!(res.ok, "{:?}", res.problems);

        let blocks = c.reading_blocks();
        let headings: Vec<_> = blocks.iter().filter(|b| b.kind == "heading").collect();
        assert_eq!(headings.len(), 3, "got blocks: {blocks:?}");
        assert_eq!(headings[0].level, Some(1));
        assert!(text_of(headings[0]).contains("Title One"));
        assert_eq!(headings[1].level, Some(2));
        assert!(text_of(headings[1]).contains("Section Two"));
        assert_eq!(headings[2].level, Some(3));
        assert!(text_of(headings[2]).contains("Subsection Three"));

        let paras: Vec<_> = blocks.iter().filter(|b| b.kind == "paragraph").collect();
        assert_eq!(paras.len(), 3, "got blocks: {blocks:?}");
        let p0_text = text_of(paras[0]);
        assert!(p0_text.contains("First paragraph text."), "got: {p0_text}");
        let first_seg = paras[0].segments.iter().find(|s| s.path.is_some()).unwrap();
        assert_eq!(first_seg.path.as_deref(), Some("main.typ"));
        assert!(first_seg.start.is_some() && first_seg.end.is_some());
        assert!(first_seg.end.unwrap() > first_seg.start.unwrap());

        // Block IDs are deterministic across recompiles.
        let blocks_again = c.reading_blocks();
        let ids_a: Vec<_> = blocks.iter().map(|b| &b.id).collect();
        let ids_b: Vec<_> = blocks_again.iter().map(|b| &b.id).collect();
        assert_eq!(ids_a, ids_b);
    }

    #[test]
    fn extracts_display_and_inline_equations_with_readable_source() {
        let mut c = compiler();
        let src = "\
Inline energy $E = m c^2$ holds.

$ a^2 + b^2 = c^2 $
";
        c.write("main.typ", FileContents::Text(src.into()));
        let res = c.compile();
        assert!(res.ok, "{:?}", res.problems);

        let blocks = c.reading_blocks();
        let para = blocks.iter().find(|b| b.kind == "paragraph").expect("para");
        let ptext = text_of(para);
        assert!(
            ptext.contains("E = m c^2"),
            "expected readable inline equation source, got: {ptext}"
        );

        let eq = blocks
            .iter()
            .find(|b| b.kind == "equation")
            .expect("equation");
        assert_eq!(eq.alt.as_deref(), Some("a^2 + b^2 = c^2"));
        assert!(text_of(eq).contains("a^2 + b^2 = c^2"));
        assert!(
            eq.segments
                .iter()
                .any(|s| s.path.as_deref() == Some("main.typ"))
        );
    }

    #[test]
    fn extracts_list_items_figures_captions_and_tables() {
        let mut c = compiler();
        c.write(
            "fig.svg",
            FileContents::Bytes(
                br#"<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20"/></svg>"#.to_vec(),
            ),
        );
        let src = "\
- Alpha item
- Beta item

#figure(
  image(\"fig.svg\", alt: \"A square diagram\", width: 2cm),
  caption: [Figure caption text],
)

#table(
  columns: 2,
  table.header([Name], [Value]),
  [Mass], [42],
  [Speed], [9],
)
";
        c.write("main.typ", FileContents::Text(src.into()));
        let res = c.compile();
        assert!(res.ok, "{:?}", res.problems);

        let blocks = c.reading_blocks();

        let items: Vec<_> = blocks.iter().filter(|b| b.kind == "item").collect();
        assert_eq!(items.len(), 2, "got blocks: {blocks:?}");
        assert!(text_of(items[0]).contains("Alpha item"));
        assert!(text_of(items[1]).contains("Beta item"));

        let fig = blocks.iter().find(|b| b.kind == "figure").expect("figure");
        assert_eq!(fig.alt.as_deref(), Some("A square diagram"));

        let cap = blocks
            .iter()
            .find(|b| b.kind == "caption")
            .expect("caption");
        assert!(text_of(cap).contains("Figure caption text"));

        let tbl = blocks.iter().find(|b| b.kind == "table").expect("table");
        let rows = tbl.rows.as_ref().expect("table rows");
        assert_eq!(rows.len(), 3, "got rows: {rows:?}");
        assert!(rows[0][0].header && rows[0][1].header);
        assert!(!rows[1][0].header && !rows[1][1].header);
        assert!(text_of(&rows[0][0].blocks[0]).contains("Name"));
        assert!(text_of(&rows[1][1].blocks[0]).contains("42"));
    }

    #[test]
    fn skips_headers_and_footers_and_handles_quotes_raw_and_footnotes() {
        let mut c = compiler();
        let src = "\
#set page(header: [Running Header], footer: [Page Footer])

#quote(block: true)[Quoted wisdom.]

```rs
let x = 1;
let y = 2;
```

Body text#footnote[Footnote detail.].
";
        c.write("main.typ", FileContents::Text(src.into()));
        let res = c.compile();
        assert!(res.ok, "{:?}", res.problems);

        let blocks = c.reading_blocks();
        let all_text: String = blocks.iter().map(text_of).collect::<Vec<_>>().join("\n");
        assert!(
            !all_text.contains("Running Header"),
            "header should be skipped: {all_text}"
        );
        assert!(
            !all_text.contains("Page Footer"),
            "footer should be skipped: {all_text}"
        );
        assert!(all_text.contains("Quoted wisdom."), "got: {all_text}");
        assert!(all_text.contains("let x = 1;"), "got: {all_text}");
        assert!(all_text.contains("let y = 2;"), "got: {all_text}");
        assert!(all_text.contains("Footnote detail."), "got: {all_text}");
        assert!(blocks.iter().any(|b| b.kind == "quote"));
        assert!(blocks.iter().any(|b| b.kind == "raw"));
        assert!(blocks.iter().any(|b| b.kind == "footnote"));
    }

    #[test]
    fn returns_empty_before_first_compile() {
        let c = compiler();
        assert!(c.reading_blocks().is_empty());
    }

    #[test]
    fn floating_figures_keep_reading_blocks_in_monotonic_page_order() {
        let mut c = compiler();
        let filler =
            "Spatial kernel estimation balances variance and bias across irregular observations. ";
        let long_para = filler.repeat(32);
        let src = format!(
            "\
#set page(width: 320pt, height: 260pt, margin: 24pt)
#set figure(placement: auto)

= Floating Layout Test

{long_para}

#figure(
  rect(width: 180pt, height: 80pt, fill: luma(220)),
  placement: top,
  caption: [Floating top figure one],
)

{long_para}

#figure(
  table(
    columns: 2,
    table.header([Metric], [Score]),
    [Accuracy], [0.95],
  ),
  placement: auto,
  caption: [Floating table two],
)

{long_para}
"
        );
        c.write("main.typ", FileContents::Text(src));
        let res = c.compile();
        assert!(res.ok, "{:?}", res.problems);
        assert!(
            res.pages.len() >= 3,
            "expected multi-page document, got {} pages",
            res.pages.len()
        );

        let blocks = c.reading_blocks();
        assert!(!blocks.is_empty());
        assert!(
            blocks.windows(2).all(|w| w[0].page <= w[1].page),
            "reading block pages jumped backwards: {:?}",
            blocks.iter().map(|b| (&b.kind, b.page)).collect::<Vec<_>>()
        );
        let all_text: String = blocks.iter().map(text_of).collect::<Vec<_>>().join("\n");
        assert!(all_text.contains("Floating top figure one"));
        assert!(all_text.contains("Floating table two"));
        assert!(blocks.iter().any(|b| b.kind == "table"));
    }

    #[test]
    fn cached_utf16_conversion_matches_linear_scan() {
        let id = crate::file_id("main.typ").unwrap();
        let long_line = "🦀αβγ".repeat(80);
        let sample = format!("Intro\r\nLine 🦀 two\n{long_line}\nTail 😀 end");
        let mut cache = std::collections::HashMap::new();
        for b in 0..=sample.len() + 2 {
            assert_eq!(
                super::byte_to_utf16_cached(&mut cache, id, &sample, b),
                crate::text_layer::byte_to_utf16(&sample, b),
                "mismatch at byte {b}"
            );
        }
    }

    #[test]
    fn multiline_paragraph_and_macro_arg_keep_verbatim_segment_ranges() {
        let mut c = compiler();
        let src = "\
#set page(width: 240pt, margin: 20pt)
#let paper(abstract: none, body) = {
  block(abstract)
  body
}

#show: paper.with(
  abstract: [
    First sentence of the abstract
    continues across a second line here.
    Third sentence ends cleanly.
  ],
)

Regular paragraph line one
continues on line two
and finishes on line three.

Alpha#h(1em)Beta
";
        c.write("main.typ", FileContents::Text(src.into()));
        let res = c.compile();
        assert!(res.ok, "{:?}", res.problems);

        let blocks = c.reading_blocks();
        let paras: Vec<_> = blocks.iter().filter(|b| b.kind == "paragraph").collect();
        assert!(paras.len() >= 2, "got blocks: {blocks:?}");

        for para in &paras {
            let ptext = text_of(para);
            for seg in &para.segments {
                if let (Some(path), Some(start), Some(end)) = (&seg.path, seg.start, seg.end) {
                    assert_eq!(path, "main.typ");
                    assert_eq!(
                        seg.text.encode_utf16().count(),
                        end - start,
                        "non-verbatim segment in {ptext:?}: {seg:?}"
                    );
                }
            }
        }
        assert!(
            blocks
                .iter()
                .flat_map(|b| &b.segments)
                .any(|s| s.path.is_none() && s.text == " "),
            "expected at least one unanchored separator space across wrapped lines"
        );
    }

    #[test]
    fn inline_symbol_equations_and_inline_math_spacing() {
        let mut c = compiler();
        let src = "\
WORKING PREPRINT $dot$ December 2026

WORKING PREPRINT $dot.c$ December 2026

We use a Student-$t$ distribution ($d <= 30$) here.
";
        c.write("main.typ", FileContents::Text(src.into()));
        let res = c.compile();
        assert!(res.ok, "{:?}", res.problems);

        let blocks = c.reading_blocks();
        let paras: Vec<_> = blocks.iter().filter(|b| b.kind == "paragraph").collect();
        assert_eq!(paras.len(), 3, "got blocks: {blocks:?}");

        let dot_text = text_of(paras[0]);
        assert!(
            !dot_text.contains("dot"),
            "expected middle dot glyph instead of 'dot', got: {dot_text:?}"
        );
        assert!(
            dot_text.contains('·') || dot_text.contains('⋅'),
            "expected '·' or '⋅' in {dot_text:?}"
        );

        let dot_c_text = text_of(paras[1]);
        assert!(
            !dot_c_text.contains("dot"),
            "expected middle dot glyph instead of 'dot.c', got: {dot_c_text:?}"
        );
        assert!(
            dot_c_text.contains('·') || dot_c_text.contains('⋅'),
            "expected '·' or '⋅' in {dot_c_text:?}"
        );

        let spacing_text = text_of(paras[2]);
        assert!(
            spacing_text.contains("Student-t"),
            "expected 'Student-t', got: {spacing_text:?}"
        );
        assert!(
            spacing_text.contains("(d ≤ 30)"),
            "expected '(d ≤ 30)', got: {spacing_text:?}"
        );
    }

    #[test]
    fn humanizes_inline_math_and_avoids_space_before_dash_or_closing_paren() {
        assert_eq!(
            super::humanize_math_source(r#"op("ESS")   < 45\% or khat > 0.55 for d <= 30"#),
            "ESS < 45% or khat > 0.55 for d ≤ 30"
        );
        assert_eq!(
            super::humanize_math_source(r#"Z_(k)^(op("PoU"))"#),
            "Z_(k)^(PoU)"
        );
        assert_eq!(
            super::humanize_math_source(r"x >= 0, a != b, x -> y, y <- x, \$c\_1"),
            "x ≥ 0, a ≠ b, x → y, y ← x, $c_1"
        );
        assert_eq!(
            super::humanize_math_source(r#"stop("x") <-- --> <=>"#),
            r#"stop("x") <-- --> <=>"#
        );

        let mut c = compiler();
        let src = "\
#set page(width: 240pt, margin: 20pt)

Threshold ($op(\"ESS\") < 45\\%$) for the $K$-th step and ($d <= 30$).

Long prefix wrapping right before ($op(\"ESS\") < 45\\% or \"khat\" > 0.55 \"for\" d <= 30$) end.
";
        c.write("main.typ", FileContents::Text(src.into()));
        let res = c.compile();
        assert!(res.ok, "{:?}", res.problems);

        let blocks = c.reading_blocks();
        let paras: Vec<_> = blocks.iter().filter(|b| b.kind == "paragraph").collect();
        assert_eq!(paras.len(), 2, "got blocks: {blocks:?}");

        let p0 = text_of(paras[0]);
        assert!(p0.contains("(ESS < 45%)"), "got: {p0:?}");
        assert!(p0.contains("K-th"), "got: {p0:?}");
        assert!(p0.contains("(d ≤ 30)"), "got: {p0:?}");

        let p1 = text_of(paras[1]);
        assert!(p1.contains("ESS < 45%"), "got: {p1:?}");
        assert!(p1.contains("d ≤ 30)"), "got: {p1:?}");
        assert!(!p1.contains(" )"), "unexpected space before ')': {p1:?}");
    }

    #[test]
    fn soft_hyphen_stripping_keeps_segment_end_accurate() {
        let mut block = super::OpenBlock::new("paragraph", 0, None, super::BlockOrigin::Tagged);
        // Literal U+00AD in source (UTF-16 length 1)
        block.push_raw_text(
            "in\u{00AD}",
            Some("main.typ".into()),
            Some(10),
            Some(13),
            None,
        );
        block.strip_trailing_soft_hyphen();
        assert_eq!(block.segments.len(), 1);
        assert_eq!(block.segments[0].text, "in");
        assert_eq!(block.segments[0].start, Some(10));
        assert_eq!(block.segments[0].end, Some(12));

        // Should NOT coalesce with text starting at 13 across the stripped soft hyphen.
        block.push_raw_text("ter", Some("main.typ".into()), Some(13), Some(16), None);
        assert_eq!(block.segments.len(), 2);
        assert_eq!(block.segments[1].text, "ter");

        // push_separator must not mutate a source-linked segment.
        block.push_separator(" ");
        assert_eq!(block.segments.len(), 3);
        assert_eq!(block.segments[1].text, "ter");
        assert_eq!(block.segments[1].end, Some(16));
        assert_eq!(block.segments[2].path, None);
        assert_eq!(block.segments[2].text, " ");
    }

    #[test]
    fn internal_cross_reference_coalesces_into_single_link_segment() {
        let mut c = compiler();
        let src = "#set heading(numbering: \"1.\")\n= Overview <sec:overview>\n\nSee @sec:overview for details.\n";
        c.write("main.typ", FileContents::Text(src.into()));
        let res = c.compile();
        assert!(res.ok, "{:?}", res.problems);

        let blocks = c.reading_blocks();
        let para = blocks
            .iter()
            .find(|b| b.kind == "paragraph" && text_of(b).contains("Section"))
            .unwrap_or_else(|| panic!("expected paragraph with ref, got: {blocks:?}"));
        let link_segs: Vec<_> = para
            .segments
            .iter()
            .filter(|s| s.target.is_some())
            .collect();
        assert_eq!(
            link_segs.len(),
            1,
            "expected cross-ref to coalesce into 1 link segment, got: {link_segs:?}"
        );
        assert!(
            link_segs[0].text.contains("Section"),
            "unexpected link text: {:?}",
            link_segs[0]
        );
    }
}
