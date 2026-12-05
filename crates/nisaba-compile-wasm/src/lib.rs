//! The browser binding of [`nisaba_compile_core::LiveCompiler`].
//!
//! The preview worker writes every file once, then only the file that
//! changed, and calls [`JsLiveCompiler::compile`]. The result lists a
//! fingerprint per page, so the worker renders only the pages that changed,
//! and the fonts the compile asked for and did not have, so the worker can
//! fetch them and compile again.

use nisaba_compile_core::{FileContents, FontEntry, LiveCompiler, PdfKind};
use wasm_bindgen::prelude::*;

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
        serde_json::to_string(&self.inner.compile()).map_err(|e| JsError::new(&e.to_string()))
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
        let kind = if archival {
            PdfKind::A2b
        } else {
            PdfKind::Plain
        };
        self.inner.pdf(kind).map_err(|e| JsError::new(&e))
    }

    /// Returns the text runs on page `index` of the last good layout as JSON `Vec<TextRun>`.
    pub fn page_text(&self, index: usize) -> Result<String, JsError> {
        serde_json::to_string(&self.inner.page_text(index))
            .map_err(|e| JsError::new(&e.to_string()))
    }

    /// Maps `(x, y)` in Typst points on page `index` to JSON `{"path": ..., "offset": ...}`
    /// (UTF-16 offset), or `None` when nothing in the project matches.
    pub fn source_at(&self, index: usize, x: f32, y: f32) -> Result<Option<String>, JsError> {
        self.inner
            .source_at(index, x, y)
            .map(|(path, offset)| {
                serde_json::to_string(&serde_json::json!({ "path": path, "offset": offset }))
                    .map_err(|e| JsError::new(&e.to_string()))
            })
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
        serde_json::to_string(&locations).map_err(|e| JsError::new(&e.to_string()))
    }
}

/// Builds `references.yml` (Hayagriva YAML) from `entries_json`, a JSON array
/// of `[id, csl_json_string]` pairs from the Loro `references` map.
#[wasm_bindgen]
pub fn references_to_hayagriva(entries_json: &str) -> Result<String, JsError> {
    let entries: Vec<(String, String)> =
        serde_json::from_str(entries_json).map_err(|e| JsError::new(&e.to_string()))?;
    Ok(nisaba_compile_core::references::hayagriva_from_csl(
        entries
            .iter()
            .map(|(id, json)| (id.as_str(), json.as_str())),
    ))
}

/// Parses imported reference bytes with `pinakes`, assigns non-colliding
/// citation keys, and finds potential duplicates against `existing_json`
/// (`[[id, csl_json_string], ...]`). Returns an `ImportPreview` as JSON.
#[expect(clippy::needless_pass_by_value, reason = "wasm-bindgen ABI")]
#[wasm_bindgen]
pub fn import_references(
    bytes: &[u8],
    format: Option<String>,
    existing_json: &str,
) -> Result<String, JsError> {
    let existing: Vec<(String, String)> =
        serde_json::from_str(existing_json).map_err(|e| JsError::new(&e.to_string()))?;
    let preview =
        nisaba_compile_core::references::import_references(bytes, format.as_deref(), &existing)
            .map_err(|e| JsError::new(&e))?;
    serde_json::to_string(&preview).map_err(|e| JsError::new(&e.to_string()))
}

/// Extracts citation keys and metadata from a `.bib` file using `pinakes`.
#[wasm_bindgen]
pub fn extract_bib_entries(text: &str) -> Result<String, JsError> {
    let entries = nisaba_compile_core::references::extract_bib_entries(text);
    serde_json::to_string(&entries).map_err(|e| JsError::new(&e.to_string()))
}
