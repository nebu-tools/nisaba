//! The browser binding of [`nisaba_compile_core::LiveCompiler`].
//!
//! The preview worker writes every file once, then only the file that
//! changed, and calls [`JsLiveCompiler::compile`]. The result lists a
//! fingerprint per page, so the worker renders only the pages that changed,
//! and the fonts the compile asked for and did not have, so the worker can
//! fetch them and compile again.

use nisaba_compile_core::{
    FileContents, FontEntry, LiveCompiler, PdfComment, PdfKind, PdfSuggestion,
};
use wasm_bindgen::prelude::*;

fn to_json<T: serde::Serialize>(value: &T) -> Result<String, JsError> {
    serde_json::to_string(value).map_err(|e| JsError::new(&e.to_string()))
}

fn pdf_kind(archival: bool) -> PdfKind {
    if archival {
        PdfKind::A2b
    } else {
        PdfKind::Plain
    }
}

#[wasm_bindgen]
pub struct JsLiveCompiler {
    inner: LiveCompiler,
}

#[wasm_bindgen]
impl JsLiveCompiler {
    /// Creates a compiler rooted at `entry`. `fonts` is the text of the
    /// build's `fonts.json`; no font is loaded yet.
    #[wasm_bindgen(constructor)]
    pub fn new(entry: &str, fonts: &str) -> Result<JsLiveCompiler, JsError> {
        let fonts: Vec<FontEntry> =
            serde_json::from_str(fonts).map_err(|e| JsError::new(&e.to_string()))?;
        LiveCompiler::new(entry, &fonts)
            .map(|inner| Self { inner })
            .map_err(|e| JsError::new(&e))
    }

    /// Returns the entry file this compiler is rooted at.
    pub fn entry(&self) -> String {
        self.inner.entry().to_owned()
    }

    /// Changes the entry file this compiler is rooted at and clears the cached layout.
    pub fn set_entry(&mut self, entry: &str) -> Result<(), JsError> {
        self.inner.set_entry(entry).map_err(|e| JsError::new(&e))
    }

    pub fn write_text(&mut self, path: &str, text: String) {
        self.inner.write(path, FileContents::Text(text));
    }

    pub fn write_bytes(&mut self, path: &str, bytes: Vec<u8>) {
        self.inner.write(path, FileContents::Bytes(bytes));
    }

    pub fn remove(&mut self, path: &str) {
        self.inner.remove(path);
    }

    /// Gives the compiler the bytes of catalogue font `index`.
    pub fn add_font(&mut self, index: usize, bytes: Vec<u8>) -> Result<(), JsError> {
        self.inner
            .add_font(index, bytes)
            .map_err(|e| JsError::new(&e))
    }

    /// Adds every face of a font file outside the catalogue (such as a font
    /// uploaded to the project) and returns how many faces were added.
    pub fn add_font_file(&mut self, bytes: Vec<u8>) -> usize {
        self.inner.add_font_file(bytes)
    }

    /// Unpacks a `.tar.gz` Typst package archive and registers it under `spec`
    /// (`@namespace/name:version`).
    pub fn add_package_archive(&mut self, spec: &str, bytes: &[u8]) -> Result<(), JsError> {
        self.inner
            .add_package_archive(spec, bytes)
            .map_err(|e| JsError::new(&e))
    }

    pub fn set_today(&mut self, year: i32, month: u8, day: u8) {
        self.inner.set_today(year, month, day);
    }

    /// Compiles and returns the `Compiled` result as JSON.
    pub fn compile(&mut self) -> Result<String, JsError> {
        to_json(&self.inner.compile())
    }

    /// Renders one page as RGBA pixels at `pixel_per_pt`. The first eight
    /// bytes are the width and height as little-endian `u32`; pixels follow.
    pub fn page_rgba(&self, index: usize, pixel_per_pt: f32) -> Option<Vec<u8>> {
        let (width, height, pixels) = self.inner.page_rgba(index, pixel_per_pt)?;
        let mut out = Vec::with_capacity(8 + pixels.len());
        out.extend_from_slice(&width.to_le_bytes());
        out.extend_from_slice(&height.to_le_bytes());
        out.extend_from_slice(&pixels);
        Some(out)
    }

    /// The PDF of the last good layout; `archival` asks for PDF/A-2b.
    pub fn pdf(&self, archival: bool) -> Result<Vec<u8>, JsError> {
        self.inner
            .pdf(pdf_kind(archival))
            .map_err(|e| JsError::new(&e))
    }

    /// Exports a PDF with native ISO-32000 `/Highlight` and linked `/Text`
    /// popup annotations parsed from `comments_json` (`Vec<PdfComment>`).
    pub fn pdf_with_annotations(
        &self,
        archival: bool,
        comments_json: &str,
    ) -> Result<Vec<u8>, JsError> {
        let comments: Vec<PdfComment> =
            serde_json::from_str(comments_json).map_err(|e| JsError::new(&e.to_string()))?;
        self.inner
            .pdf_with_annotations(pdf_kind(archival), &comments)
            .map_err(|e| JsError::new(&e))
    }

    /// Exports a rendered review PDF with visual highlights, badges,
    /// tracked-change tints/strikethroughs, optional native annotations,
    /// and a Typst-typeset summary appendix.
    pub fn pdf_rendered_review(
        &self,
        archival: bool,
        comments_json: &str,
        suggestions_json: &str,
        include_annotations: bool,
    ) -> Result<Vec<u8>, JsError> {
        let comments: Vec<PdfComment> =
            serde_json::from_str(comments_json).map_err(|e| JsError::new(&e.to_string()))?;
        let suggestions: Vec<PdfSuggestion> =
            serde_json::from_str(suggestions_json).map_err(|e| JsError::new(&e.to_string()))?;
        self.inner
            .pdf_rendered_review(
                pdf_kind(archival),
                &comments,
                &suggestions,
                include_annotations,
            )
            .map_err(|e| JsError::new(&e))
    }

    /// Returns the text runs on page `index` of the last good layout as JSON `Vec<TextRun>`.
    pub fn page_text(&self, index: usize) -> Result<String, JsError> {
        to_json(&self.inner.page_text(index))
    }

    /// Returns semantic reading-order blocks for the accessible Text View as JSON `Vec<ReadingBlock>`.
    pub fn reading_blocks(&self) -> Result<String, JsError> {
        to_json(&self.inner.reading_blocks())
    }

    /// Maps `(x, y)` in Typst points on page `index` to JSON `{"path": ..., "offset": ...}`
    /// (UTF-16 offset), or `None` when nothing in the project matches.
    pub fn source_at(&self, index: usize, x: f32, y: f32) -> Result<Option<String>, JsError> {
        self.inner
            .source_at(index, x, y)
            .map(|(path, offset)| to_json(&serde_json::json!({ "path": path, "offset": offset })))
            .transpose()
    }

    /// Maps a UTF-16 offset in `path` to JSON `[{"page": ..., "x": ..., "y": ...}]`.
    pub fn preview_at(&self, path: &str, offset: usize) -> Result<String, JsError> {
        let locations: Vec<serde_json::Value> = self
            .inner
            .preview_at(path, offset)
            .into_iter()
            .map(|(page, x, y)| serde_json::json!({ "page": page, "x": x, "y": y }))
            .collect();
        to_json(&locations)
    }

    /// Maps a UTF-16 source range in `path` to JSON `Vec<PageRect>`.
    pub fn range_rects(
        &self,
        path: &str,
        start_utf16: usize,
        end_utf16: usize,
    ) -> Result<String, JsError> {
        to_json(&self.inner.range_rects(path, start_utf16, end_utf16))
    }

    /// Resolves a selection `(x1, y1)` → `(x2, y2)` on `page` to JSON `SourceRange` or `None`.
    pub fn source_range_at(
        &self,
        page: usize,
        x1: f32,
        y1: f32,
        x2: f32,
        y2: f32,
    ) -> Result<Option<String>, JsError> {
        self.inner
            .source_range_at(page, x1, y1, x2, y2)
            .as_ref()
            .map(to_json)
            .transpose()
    }

    /// Returns Typst autocompletion candidates as JSON `CompletionResult`, or `None`.
    pub fn complete(
        &self,
        path: &str,
        utf16_offset: usize,
        explicit: bool,
    ) -> Result<Option<String>, JsError> {
        self.inner
            .complete(path, utf16_offset, explicit)
            .as_ref()
            .map(to_json)
            .transpose()
    }

    /// Returns hover tooltip info as JSON `TooltipInfo`, or `None`.
    pub fn tooltip(&self, path: &str, utf16_offset: usize) -> Result<Option<String>, JsError> {
        self.inner
            .tooltip(path, utf16_offset)
            .as_ref()
            .map(to_json)
            .transpose()
    }

    /// Extracts AST headings from `path` as JSON `Vec<HeadingEntry>`.
    pub fn outline(&self, path: &str) -> Result<String, JsError> {
        to_json(&self.inner.outline(path))
    }
}

/// Formats a Typst source file with `typstyle-core`.
#[wasm_bindgen]
pub fn format_typst(source: &str) -> Result<String, JsError> {
    nisaba_compile_core::format_typst(source).map_err(|e| JsError::new(&e))
}
